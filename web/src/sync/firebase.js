import { Capacitor, registerPlugin } from '@capacitor/core';
import { VaultUiError } from '../errors.js';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  browserLocalPersistence, browserPopupRedirectResolver, connectAuthEmulator, createUserWithEmailAndPassword, deleteUser, GoogleAuthProvider,
  EmailAuthProvider, getMultiFactorResolver, indexedDBLocalPersistence, initializeAuth, inMemoryPersistence, multiFactor, onAuthStateChanged,
  reauthenticateWithCredential, reload, sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword,
  signInWithCredential, signInWithPopup, signOut, TotpMultiFactorGenerator, updateCurrentUser,
} from 'firebase/auth';
import {
  Bytes, Timestamp, collection, connectFirestoreEmulator, disableNetwork, doc, documentId, enableNetwork, getDocFromServer,
  getDocsFromServer, getFirestore, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, setDoc, startAfter, where,
} from 'firebase/firestore';
import { sameEnvelope, sameHeader } from '../storage/vault-store.js';
import { firstPlace, furtherPlace } from './place.js';
import { hasSession, sessionKey } from './sessions.js';

const nativeGoogle = registerPlugin('HirzGoogle');

function parseBytes(value, errorKey, min, max = min) {
  if (typeof value === 'string' && /^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/').replace(/=+$/, '');
    try {
      value = Bytes.fromBase64String(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    } catch {
      throw new VaultUiError(errorKey);
    }
  }
  if (!(value instanceof Bytes)) throw new VaultUiError(errorKey);
  const size = value.toUint8Array().length;
  if (size < min || size > max) throw new VaultUiError(errorKey);
  return value;
}

const pack = (value, min, max) => parseBytes(value, 'error.localSyncFormat', min, max);
const unpack = (value, min, max) => parseBytes(value, 'error.cloudSyncFormat', min, max)
  .toBase64().replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function packHeader(header) {
  if (header?.version !== 1 || !/^[0-9a-f]{32}$/.test(header.vaultId)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return {
    salt: pack(header.salt, 16), nonce: pack(header.nonce, 24), ciphertext: pack(header.ciphertext, 48),
  };
}

function readHeader(snapshot) {
  if (!snapshot.exists()) return null;
  const { version, vaultId, salt, nonce, ciphertext } = snapshot.data();
  if (version !== 1 || !/^[0-9a-f]{32}$/.test(vaultId)) throw new VaultUiError('error.cloudSyncFormat');
  return { version, vaultId, salt: unpack(salt, 16), nonce: unpack(nonce, 24), ciphertext: unpack(ciphertext, 48) };
}
function frame(snapshot) {
  if (!snapshot.exists()) return null;
  const { version, revision, nonce, ciphertext, updatedAt } = snapshot.data();
  return {
    id: snapshot.id, envelope: { version, revision, nonce: unpack(nonce, 24), ciphertext: unpack(ciphertext, 17, 32785) },
    updatedAt: { seconds: updatedAt.seconds, nanoseconds: updatedAt.nanoseconds },
  };
}

function readName(data) {
  if (!data) return undefined;
  return {
    version: 1, revision: data.revision, nonce: unpack(data.nonce, 24), ciphertext: unpack(data.ciphertext, 17, 512),
  };
}

function packName({ revision, nonce, ciphertext }) {
  return { revision, nonce: pack(nonce, 24), ciphertext: pack(ciphertext, 17, 512) };
}

// An unreadable wrapper counts as missing, so the app can ask for a new recovery code.
function readRecovery(data) {
  if (data?.version !== 2) return undefined;
  try {
    return { version: 2, salt: unpack(data.salt, 16), nonce: unpack(data.nonce, 24), ciphertext: unpack(data.ciphertext, 48) };
  } catch {
    return undefined;
  }
}

function packRecovery({ version, salt, nonce, ciphertext }) {
  // Wrappers for the old 64-character codes stay on the device that made them.
  if (version !== 2) throw new VaultUiError('error.localSyncFormat');
  return { version, salt: pack(salt, 16), nonce: pack(nonce, 24), ciphertext: pack(ciphertext, 48) };
}

const newVault = (candidate, nameEnvelope, recovery) => ({
  version: candidate.version, vaultId: candidate.vaultId, ...packHeader(candidate), createdAt: serverTimestamp(),
  ...(nameEnvelope && { nameEnvelope: packName(nameEnvelope) }),
  ...(recovery && { recovery: packRecovery(recovery) }),
});

const isTotp = factor => factor.factorId === TotpMultiFactorGenerator.FACTOR_ID;

// Firebase keeps one session per app name. The account that was here first uses the unnamed app.
function openAuth(options, emulators, scope, persistence = [indexedDBLocalPersistence, browserLocalPersistence]) {
  const app = initializeApp(options, scope || undefined);
  const auth = initializeAuth(app, { persistence });
  if (emulators && !auth.emulatorConfig) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  return { app, auth };
}

let signIns = 0;

/**
 * The connection of one account. A `temporary` one keeps its session in memory only, so a sign-in that is
 * canceled or fails leaves nothing on this device. `place` is always the path of a cloud vault, from `place.js`.
 */
export function firebaseConnection(options, emulators, { scope = '', temporary = false } = {}) {
  const { app, auth } = temporary
    ? openAuth(options, emulators, `sign-in-${++signIns}`, inMemoryPersistence)
    : openAuth(options, emulators, scope);
  const db = getFirestore(app);
  if (emulators) connectFirestoreEmulator(db, '127.0.0.1', 8187);
  const headerRef = place => doc(db, ...place);
  const deletedRef = (uid, vaultId) => doc(db, 'users', uid, 'deletedVaults', vaultId);
  async function getVault(place) {
    const snapshot = await getDocFromServer(headerRef(place));
    const data = snapshot.data();
    if (data?.deleting) throw new VaultUiError('error.vaultDeleting');
    return {
      header: readHeader(snapshot), nameEnvelope: readName(data?.nameEnvelope), recovery: readRecovery(data?.recovery),
      created: data?.createdAt?.toMillis?.(),
    };
  }
  /** Rules that do not know further vaults refuse the question. That says nothing about the account, so there are none then. */
  async function furtherVaults(uid, most = Infinity) {
    const found = [], size = Math.min(most, 20); // The rules allow 20 at a time.
    try {
      while (true) {
        const page = await getDocsFromServer(query(collection(db, 'users', uid, 'vaults'), orderBy(documentId()), limit(size),
          ...(found.length ? [startAfter(found.at(-1))] : [])));
        found.push(...page.docs);
        if (page.size < size || found.length >= most) return found;
      }
    } catch (error) {
      if (error.code !== 'permission-denied') throw error;
      return [];
    }
  }
  async function clearVaultRecords(ref, canRemove) {
    // Keep rule lookups and transaction sizes bounded for large vaults.
    while (true) {
      const page = await getDocsFromServer(query(collection(ref, 'records'), limit(8)));
      if (page.empty) return;
      const removed = await runTransaction(db, async tx => {
        const snapshot = await tx.get(ref);
        if (!canRemove(snapshot)) return false;
        for (const record of page.docs) tx.delete(record.ref);
        return true;
      });
      if (!removed) return;
    }
  }

  return {
    identity: user => `${options.projectId}:${user.uid}`,
    currentUser: () => auth.currentUser,
    // Firebase starts signed out when the storage takes over 2.5 seconds, for example right after an app update.
    ready: () => auth.authStateReady(),
    hasSavedAccount: () => hasSession(sessionKey(options.apiKey, scope)),
    observe: callback => onAuthStateChanged(auth, callback),
    /** `changed` is told whether the cloud vault is there, and `ended` gets the error when no more follow. */
    observeVault: (place, changed, ended) => onSnapshot(headerRef(place), { includeMetadataChanges: true }, snapshot => {
      if (!snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites) changed(snapshot.exists());
    }, ended),
    /**
     * Reads only the newest record. `changed` gets the time when the server stored it, or nothing while the vault has no
     * records, and `ended` gets the error when no more follow.
     */
    observeRecords: (place, changed, ended) => onSnapshot(
      query(collection(headerRef(place), 'records'), orderBy('updatedAt', 'desc'), limit(1)), { includeMetadataChanges: true },
      snapshot => {
        if (snapshot.metadata.fromCache) return;
        const at = snapshot.docs[0]?.data().updatedAt;
        changed(at && { seconds: at.seconds, nanoseconds: at.nanoseconds });
      }, ended),
    signIn: async () => {
      if (Capacitor.getPlatform() === 'android') {
        const { idToken } = await nativeGoogle.signIn();
        return signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
      }
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      return signInWithPopup(auth, provider, browserPopupRedirectResolver);
    },
    signInWithGoogleToken: idToken => signInWithCredential(auth, GoogleAuthProvider.credential(idToken)),
    signInWithPassword: (email, password) => signInWithEmailAndPassword(auth, email, password),
    register: (email, password) => createUserWithEmailAndPassword(auth, email, password),
    // When Firebase holds a sign-in back for the second step, returns the function that completes it with a code.
    secondStep: error => {
      if (error?.code !== 'auth/multi-factor-auth-required') return undefined;
      const resolver = getMultiFactorResolver(auth, error);
      const factor = resolver.hints.find(isTotp);
      return factor && (code => resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(factor.uid, code)));
    },
    signInDetails: async account => {
      const { signInProvider, authTime } = await account.getIdTokenResult();
      return { google: signInProvider === 'google.com', age: Date.now() - Date.parse(authTime) };
    },
    // Repeats the first step of the current sign-in. It keeps the same provider, because access rules depend on it.
    confirmPassword: (account, password) =>
      reauthenticateWithCredential(account, EmailAuthProvider.credential(account.email, password)),
    confirmGoogle: async (account, idToken) =>
      reauthenticateWithCredential(account, GoogleAuthProvider.credential(idToken ?? (await nativeGoogle.signIn()).idToken)),
    secondFactor: async account => {
      await reload(account);
      return multiFactor(account).enrolledFactors.find(isTotp)?.uid;
    },
    startSecondFactor: async account => {
      const secret = await TotpMultiFactorGenerator.generateSecret(await multiFactor(account).getSession());
      return {
        key: secret.secretKey,
        url: secret.generateQrCodeUrl(encodeURIComponent(account.email), 'HirzPass'),
        // Firebase refuses a second factor without a name.
        finish: code => multiFactor(account).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, code), 'Authenticator app'),
      };
    },
    removeSecondFactor: (account, factor) => multiFactor(account).unenroll(factor),
    verifyEmail: user => sendEmailVerification(user),
    resetPassword: email => sendPasswordResetEmail(auth, email),
    access: async user => {
      const claims = await user.getIdTokenResult(true);
      if (!['google.com', 'password'].includes(claims.signInProvider) || !user.emailVerified || !user.email) {
        return { approved: false, admin: false };
      }
      const admin = await getDocFromServer(doc(db, 'accessAdmin', 'owner')).then(() => true, error => {
        if (error.code !== 'permission-denied') throw error;
        return false;
      });
      if (admin) return { approved: true, admin };
      const email = user.email.toLowerCase();
      const invitation = await getDocFromServer(doc(db, 'invitations', email));
      if (invitation.exists()) {
        if (invitation.data().active !== true) return { approved: false, admin };
        if (invitation.data().firstAccessAt) return { approved: true, admin };
        const approved = await runTransaction(db, async transaction => {
          const current = await transaction.get(invitation.ref);
          if (current.data()?.active !== true) return false;
          if (!current.data().firstAccessAt) transaction.update(invitation.ref, { firstAccessAt: serverTimestamp() });
          return true;
        });
        return { approved, admin };
      }
      const legacy = await getDocFromServer(doc(db, 'approvedUsers', user.uid));
      return { approved: legacy.data()?.active === true, admin };
    },
    listAccess: async () => {
      const result = await Promise.all(['invitations', 'approvedUsers'].map(async name => {
        const snapshot = await getDocsFromServer(collection(db, name));
        return snapshot.docs.map(row => ({
          id: row.id, active: row.data().active === true, legacy: name === 'approvedUsers',
          firstAccess: row.data().firstAccessAt?.toDate(),
        }));
      }));
      return result.flat().sort((a, b) => Number(b.active) - Number(a.active) || a.id.localeCompare(b.id));
    },
    setAccess: (id, active, legacy = false) => setDoc(doc(db, legacy ? 'approvedUsers' : 'invitations', id),
      legacy ? { active } : { active, updatedAt: serverTimestamp() }, { merge: true }),
    // Only the access record goes away. The mark beside it keeps a legacy approval from giving the access back.
    // A transaction needs the server, so nothing waits here for a later connection.
    removeAccess: (id, legacy = false) => runTransaction(db, async transaction => {
      const ref = doc(db, legacy ? 'approvedUsers' : 'invitations', id);
      if (!(await transaction.get(ref)).exists()) return;
      transaction.delete(ref);
      if (!legacy) transaction.set(doc(db, 'removedAccess', id), { deletedAt: serverTimestamp() });
    }),
    signOut: account => !account || auth.currentUser === account ? signOut(auth) : Promise.resolve(),
    /** Keeps the session of a user who has just signed in here, next to the sessions of the other accounts. */
    saveSession: async (scope, user) => {
      const saved = openAuth(options, emulators, scope).auth;
      await saved.authStateReady();
      await updateCurrentUser(saved, user);
    },
    // After a lost connection Firestore waits up to 90 seconds before it tries again, and answers "unavailable" at once
    // until then. It only notices by itself when the browser says that it is online again. This ends the wait.
    reconnect: async () => {
      await disableNetwork(db);
      await enableNetwork(db);
    },
    close: () => deleteApp(app),
    // Deletes with a copy in memory. The saved session stays until this device is done, so that after an
    // interruption the next start can still ask the server whether the account is really gone.
    deleteAccount: async account => {
      if (auth.currentUser?.uid !== account.uid) throw new VaultUiError('access.required');
      const copy = openAuth(options, emulators, `delete-${++signIns}`, inMemoryPersistence);
      try {
        await updateCurrentUser(copy.auth, auth.currentUser);
        await deleteUser(copy.auth.currentUser);
      } finally {
        void deleteApp(copy.app).catch(() => {});
      }
    },
    getVault,
    getHeader: async place => (await getVault(place)).header,
    /** Whether the account still has any cloud vault, also one that no device here knows. */
    hasVaults: async uid => Boolean((await getVault(firstPlace(uid))).header)
      || !(await getDocsFromServer(query(collection(db, 'users', uid, 'vaults'), limit(1)))).empty,
    hasFurtherVaults: async uid => (await furtherVaults(uid, 1)).length > 0,
    /** Every cloud vault of the account, the oldest first, with what can be told without opening one. */
    listVaults: async uid => {
      const [first, further] = await Promise.all([getDocFromServer(headerRef(firstPlace(uid))), furtherVaults(uid)]);
      return [...(first.exists() ? [first] : []), ...further].map(snapshot => ({
        vaultId: String(snapshot.data().vaultId ?? ''), created: snapshot.data().createdAt?.toMillis?.(), further: snapshot !== first,
        deleting: snapshot.data().deleting === true,
      })).sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
    },
    isVaultDeleted: async (uid, vaultId) => (await getDocFromServer(deletedRef(uid, vaultId))).exists(),
    publishVaultName: (place, header, expectedRevision, envelope) => runTransaction(db, async tx => {
      const ref = headerRef(place);
      const snapshot = await tx.get(ref);
      if (snapshot.data()?.deleting) throw new VaultUiError('error.vaultDeleting');
      if (!sameHeader(readHeader(snapshot), header)) throw new VaultUiError('error.cloudMismatch');
      if ((snapshot.data().nameEnvelope?.revision ?? 0) !== expectedRevision) return false;
      tx.update(ref, { nameEnvelope: packName(envelope) });
      return true;
    }),

    // A new recovery wrapper replaces the old one in the same write as the header, or not at all.
    rotateHeader: (place, previous, next, recovery) => runTransaction(db, async transaction => {
      const ref = headerRef(place);
      const snapshot = await transaction.get(ref);
      if (snapshot.data()?.deleting) throw new VaultUiError('error.vaultDeleting');
      if (sameHeader(readHeader(snapshot), next)) return;
      if (!sameHeader(readHeader(snapshot), previous)) throw new VaultUiError('error.cloudMismatch');
      transaction.update(ref, { ...packHeader(next), ...(recovery && { recovery: packRecovery(recovery) }) });
    }),

    removeVault: async (place, header, permanent = false) => {
      const ref = headerRef(place);
      const marked = await runTransaction(db, async transaction => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) return false;
        if (!sameHeader(readHeader(snapshot), header)) throw new VaultUiError('error.cloudMismatch');
        if (!snapshot.data().deleting) transaction.update(ref, { deleting: true });
        return true;
      });
      if (!marked) return;
      await clearVaultRecords(ref, snapshot => {
        if (!snapshot.exists()) return false;
        if (!snapshot.data().deleting || !sameHeader(readHeader(snapshot), header)) {
          throw new VaultUiError('error.cloudMismatch');
        }
        return true;
      });
      await runTransaction(db, async transaction => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) return;
        if (!snapshot.data().deleting || !sameHeader(readHeader(snapshot), header)) {
          throw new VaultUiError('error.cloudMismatch');
        }
        if (permanent) transaction.set(deletedRef(place[1], header.vaultId), { deletedAt: serverTimestamp() });
        transaction.delete(ref);
      });
    },

    /**
     * Finishes the deletion of a `vault` from `listVaults` that stopped half way, also for a device that never had it. It never
     * begins one: each step asks the server first whether this same vault still has the mark. Tells whether it is gone, or
     * `false` when another one is there now. It leaves no note in `deletedVaults`, so a copy on another device stays there.
     */
    finishDeletion: async (uid, { vaultId, created, further }) => {
      const ref = headerRef(further ? furtherPlace(uid, vaultId) : firstPlace(uid));
      const isMarked = snapshot => {
        const data = snapshot.data();
        return data?.deleting === true && String(data.vaultId ?? '') === vaultId && data.createdAt?.toMillis?.() === created;
      };
      try {
        await clearVaultRecords(ref, isMarked);
        return await runTransaction(db, async transaction => {
          const snapshot = await transaction.get(ref);
          if (!snapshot.exists()) return true;
          if (!isMarked(snapshot)) return false;
          transaction.delete(ref);
          return true;
        });
      } catch (error) {
        // The rules also refuse the records of a vault that is gone, when another device finished first.
        if (error.code !== 'permission-denied') throw error;
        const snapshot = await getDocFromServer(ref);
        if (isMarked(snapshot)) throw error;
        return !snapshot.exists();
      }
    },

    /**
     * Links a vault, beside the first one when the account has one already. Tells what to note with it, or `false` when the
     * cloud holds this vault with another header.
     */
    attach: (uid, candidate, nameEnvelope, recovery) => runTransaction(db, async tx => {
      const vault = newVault(candidate, nameEnvelope, recovery);
      const ref = headerRef(firstPlace(uid));
      const snapshot = await tx.get(ref);
      // One vault is never in both places.
      const beside = headerRef(furtherPlace(uid, candidate.vaultId));
      const same = await tx.get(beside);
      if (same.exists()) {
        if (same.data().deleting) throw new VaultUiError('error.vaultDeleting');
        return sameHeader(readHeader(same), candidate) && { further: true };
      }
      if (snapshot.data()?.deleting) throw new VaultUiError('error.vaultDeleting');
      const header = readHeader(snapshot);
      // The same vault with another password is no new one.
      if (header?.vaultId === candidate.vaultId) return sameHeader(header, candidate) && {};
      if ((await tx.get(deletedRef(uid, candidate.vaultId))).exists()) throw new VaultUiError('error.vaultDeleted');
      tx.set(header ? beside : ref, vault);
      return header ? { further: true } : {};
    }),

    replaceBrokenVault: async (uid, candidate, isCurrent, nameEnvelope, recovery) => {
      const vault = newVault(candidate, nameEnvelope, recovery);
      const ref = headerRef(firstPlace(uid));
      const repairing = await runTransaction(db, async tx => {
        const snapshot = await tx.get(ref);
        // The rules refuse the last step for a vault that is already in the other place, so this must not begin either.
        const further = await tx.get(headerRef(furtherPlace(uid, candidate.vaultId)));
        if (!isCurrent()) throw new VaultUiError('error.locked');
        if (further.exists()) throw new VaultUiError('error.cloudRepairChanged');
        if (snapshot.data()?.deleting) throw new VaultUiError('error.vaultDeleting');
        try {
          const existing = readHeader(snapshot);
          if (!sameHeader(existing, candidate)) throw new VaultUiError('error.cloudRepairChanged');
          return false;
        } catch (error) {
          if (!(error instanceof VaultUiError) || error.key !== 'error.cloudSyncFormat') throw error;
          if (snapshot.data().repairing !== true) tx.update(ref, { repairing: true });
          return true;
        }
      });
      if (!repairing) return {};
      await clearVaultRecords(ref, snapshot => {
        if (!isCurrent()) throw new VaultUiError('error.locked');
        return snapshot.data()?.repairing === true;
      });
      await runTransaction(db, async tx => {
        const snapshot = await tx.get(ref);
        if (!isCurrent()) throw new VaultUiError('error.locked');
        if (snapshot.data()?.repairing !== true) {
          if (sameHeader(readHeader(snapshot), candidate)) return;
          throw new VaultUiError('error.cloudRepairChanged');
        }
        if ((await tx.get(deletedRef(uid, candidate.vaultId))).exists()) throw new VaultUiError('error.vaultDeleted');
        tx.set(ref, vault);
      });
      return {};
    },

    write: (place, header, op) => runTransaction(db, async tx => {
      const parent = headerRef(place);
      const ref = doc(parent, 'records', op.id);
      if (!sameHeader(readHeader(await tx.get(parent)), header)) throw new VaultUiError('error.cloudMismatch');
      const remote = frame(await tx.get(ref));
      if (sameEnvelope(remote?.envelope, op.envelope)) return remote;
      if (remote ? !sameEnvelope(remote.envelope, op.parent) : op.parent) {
        if (!remote) throw new VaultUiError('error.parentMissing');
        return remote;
      }
      const { version, revision, nonce, ciphertext } = op.envelope;
      const fields = {
        version, revision, nonce: pack(nonce, 24), ciphertext: pack(ciphertext, 17, 32785), updatedAt: serverTimestamp(),
      };
      if (remote) tx.update(ref, fields);
      else tx.set(ref, { ...fields, createdAt: serverTimestamp() });
      return { id: op.id, envelope: op.envelope, updatedAt: null };
    }),

    async *pull(place, cursor) {
      const ref = collection(headerRef(place), 'records');
      const constraints = [orderBy('updatedAt'), orderBy(documentId()), limit(100)];
      if (cursor) constraints.push(where('updatedAt', '>=', new Timestamp(cursor.seconds, cursor.nanoseconds)));
      let last;
      while (true) {
        const page = await getDocsFromServer(query(ref, ...constraints, ...(last ? [startAfter(last)] : [])));
        if (page.empty) return;
        yield page.docs.map(frame);
        if (page.size < 100) return;
        last = page.docs.at(-1);
      }
    },
  };
}
