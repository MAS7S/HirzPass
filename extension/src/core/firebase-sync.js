import { deleteApp, getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  TotpMultiFactorGenerator,
  connectAuthEmulator,
  getMultiFactorResolver,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithCredential,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
} from 'firebase/auth/web-extension';
import {
  Bytes,
  Timestamp,
  collection,
  connectFirestoreEmulator,
  doc,
  documentId,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
} from 'firebase/firestore/lite';
import { VaultUiError } from '../../../web/src/errors.js';
import { sameEnvelope, sameHeader } from '../../../web/src/storage/vault-store.js';
import { firstPlace, furtherPlace } from '../../../web/src/sync/place.js';
import { firebaseOptions, useEmulators } from './config.js';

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

function readHeader(snapshot) {
  if (!snapshot.exists()) return null;
  const { version, vaultId, salt, nonce, ciphertext } = snapshot.data();
  if (version !== 1 || !/^[0-9a-f]{32}$/.test(vaultId)) {
    throw new VaultUiError('error.cloudSyncFormat');
  }
  return {
    version,
    vaultId,
    salt: unpack(salt, 16),
    nonce: unpack(nonce, 24),
    ciphertext: unpack(ciphertext, 48),
  };
}

function frame(snapshot) {
  if (!snapshot.exists()) return null;
  const { version, revision, nonce, ciphertext, updatedAt } = snapshot.data();
  if (version !== 1 || !Number.isSafeInteger(revision) || revision < 1 || !updatedAt) {
    throw new VaultUiError('error.cloudSyncFormat');
  }
  return {
    id: snapshot.id,
    envelope: {
      version,
      revision,
      nonce: unpack(nonce, 24),
      ciphertext: unpack(ciphertext, 17, 32785),
    },
    updatedAt: {
      seconds: updatedAt.seconds,
      nanoseconds: updatedAt.nanoseconds,
    },
  };
}

function readName(data) {
  if (!data) return undefined;
  if (!Number.isSafeInteger(data.revision) || data.revision < 1) {
    throw new VaultUiError('error.cloudSyncFormat');
  }
  return {
    version: 1,
    revision: data.revision,
    nonce: unpack(data.nonce, 24),
    ciphertext: unpack(data.ciphertext, 17, 512),
  };
}

/**
 * Create an MV3 Service Worker compatible Firebase Auth + Firestore Lite client.
 * Uses pure fetch() via firebase/firestore/lite and indexedDBLocalPersistence via firebase/auth/web-extension.
 */
export function createExtensionFirebase(options = firebaseOptions, emulators = useEmulators, scope = '') {
  if (!options) {
    throw new VaultUiError('error.setup');
  }

  // The same names as in the app (web/src/sync/firebase.js), so both read the same saved sign-in.
  const app = getApps().find(known => known.name === (scope || '[DEFAULT]')) ?? initializeApp(options, scope || undefined);
  const auth = initializeAuth(app, { persistence: indexedDBLocalPersistence });
  const db = getFirestore(app);

  if (emulators) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8187);
  }

  /** `further` is the id of a vault that is not the first one of the account. */
  const headerRef = (uid, further) => doc(db, ...(further ? furtherPlace(uid, further) : firstPlace(uid)));

  async function waitForAuthReady() {
    if (typeof auth.authStateReady === 'function') {
      await auth.authStateReady();
      return auth.currentUser;
    }
    return new Promise(resolve => {
      const unsubscribe = onAuthStateChanged(
        auth,
        user => {
          unsubscribe();
          resolve(user);
        },
        () => {
          unsubscribe();
          resolve(null);
        },
      );
    });
  }

  async function getVault(uid, further) {
    const snapshot = await getDoc(headerRef(uid, further));
    const data = snapshot.data();
    if (data?.deleting) throw new VaultUiError('error.vaultDeleting');
    return {
      header: readHeader(snapshot),
      nameEnvelope: readName(data?.nameEnvelope),
    };
  }

  async function access(user) {
    const claims = await user.getIdTokenResult(true);
    if (!['google.com', 'password'].includes(claims.signInProvider) || !user.emailVerified || !user.email) {
      return { approved: false, admin: false };
    }
    const admin = await getDoc(doc(db, 'accessAdmin', 'owner')).then(
      () => true,
      error => {
        if (error.code !== 'permission-denied') throw error;
        return false;
      },
    );
    if (admin) return { approved: true, admin };

    const email = user.email.toLowerCase();
    const invitation = await getDoc(doc(db, 'invitations', email));
    if (invitation.exists()) {
      if (invitation.data().active !== true) return { approved: false, admin };
      if (invitation.data().firstAccessAt) return { approved: true, admin };
      const approved = await runTransaction(db, async transaction => {
        const current = await transaction.get(invitation.ref);
        if (current.data()?.active !== true) return false;
        if (!current.data().firstAccessAt) {
          transaction.update(invitation.ref, { firstAccessAt: serverTimestamp() });
        }
        return true;
      });
      return { approved, admin };
    }

    const legacy = await getDoc(doc(db, 'approvedUsers', user.uid));
    return { approved: legacy.data()?.active === true, admin };
  }

  async function* pull(uid, cursor, further) {
    const ref = collection(headerRef(uid, further), 'records');
    const constraints = [orderBy('updatedAt'), orderBy(documentId()), limit(100)];
    if (cursor) {
      constraints.push(where('updatedAt', '>=', new Timestamp(cursor.seconds, cursor.nanoseconds)));
    }
    let last;
    while (true) {
      const page = await getDocs(query(ref, ...constraints, ...(last ? [startAfter(last)] : [])));
      if (page.empty) return;
      yield page.docs.map(frame);
      if (page.size < 100) return;
      last = page.docs.at(-1);
    }
  }

  const write = (uid, header, op, further) => runTransaction(db, async tx => {
    const parent = headerRef(uid, further);
    const ref = doc(parent, 'records', op.id);
    if (!sameHeader(readHeader(await tx.get(parent)), header)) {
      throw new VaultUiError('error.cloudMismatch');
    }
    const remote = frame(await tx.get(ref));
    if (sameEnvelope(remote?.envelope, op.envelope)) return remote;
    if (remote ? !sameEnvelope(remote.envelope, op.parent) : op.parent) {
      if (!remote) throw new VaultUiError('error.parentMissing');
      return remote;
    }
    const { version, revision, nonce, ciphertext } = op.envelope;
    const fields = {
      version,
      revision,
      nonce: pack(nonce, 24),
      ciphertext: pack(ciphertext, 17, 32785),
      updatedAt: serverTimestamp(),
    };
    if (remote) tx.update(ref, fields);
    else tx.set(ref, { ...fields, createdAt: serverTimestamp() });
    return { id: op.id, envelope: op.envelope, updatedAt: null };
  });

  return {
    identity: user => `${options.projectId}:${user.uid}`,
    currentUser: () => auth.currentUser,
    waitForAuthReady,
    signInWithPassword: (email, password) => signInWithEmailAndPassword(auth, email, password),
    signInWithGoogleToken: idToken => signInWithCredential(auth, GoogleAuthProvider.credential(idToken)),
    // When Firebase holds a sign-in back for the second step, returns the function that completes it with a code.
    secondStep: error => {
      if (error?.code !== 'auth/multi-factor-auth-required') return undefined;
      const resolver = getMultiFactorResolver(auth, error);
      const factor = resolver.hints.find(hint => hint.factorId === TotpMultiFactorGenerator.FACTOR_ID);
      return factor && (code => resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(factor.uid, code)));
    },
    verifyEmail: user => sendEmailVerification(user),
    signOut: account => (!account || auth.currentUser === account ? firebaseSignOut(auth) : Promise.resolve()),
    access,
    getVault,
    pull,
    write,
    close: () => deleteApp(app),
  };
}
