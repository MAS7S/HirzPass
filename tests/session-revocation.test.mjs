// Uses ID tokens issued by the Auth emulator rather than mocked claims, because the
// revocation rules depend on the token's own auth_time reaching Firestore.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider, connectAuthEmulator, createUserWithEmailAndPassword, inMemoryPersistence,
  initializeAuth, signInWithCredential, signInWithEmailAndPassword,
} from 'firebase/auth';
import {
  Bytes, collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, getDocs, getFirestore,
  runTransaction, serverTimestamp, setDoc, updateDoc, writeBatch,
} from 'firebase/firestore';

const PROJECT = 'demo-password-vault';
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099';
const [FIRESTORE_HOST, FIRESTORE_PORT] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8187').split(':');
const PASSWORD = 'emulator-only-password';
const apps = [];
let environment;
let accounts = 0;

before(async () => {
  environment = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: await readFile(new URL('../firestore.rules', import.meta.url), 'utf8') },
  });
});
beforeEach(() => environment.clearFirestore());
after(async () => {
  await Promise.all(apps.map(app => deleteApp(app)));
  await environment?.cleanup();
});

const bytes = (length, fill = 1) => Bytes.fromUint8Array(new Uint8Array(length).fill(fill));
const headerFields = () => ({
  version: 1, vaultId: 'a'.repeat(32), salt: bytes(16), nonce: bytes(24),
  ciphertext: bytes(48), createdAt: serverTimestamp(),
});
const recordFields = () => ({
  version: 1, revision: 1, nonce: bytes(24), ciphertext: bytes(80),
  createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
});
const header = device => doc(device.db, 'users', device.uid, 'vault', 'header');
const records = device => collection(header(device), 'records');
const record = (device, digit = 'b') => doc(records(device), digit.repeat(32));
const sessions = device => doc(device.db, 'users', device.uid, 'security', 'sessions');
const seed = write => environment.withSecurityRulesDisabled(context => write(context.firestore()));

function client() {
  const app = initializeApp({ apiKey: 'emulator', projectId: PROJECT }, `device-${apps.length}`);
  apps.push(app);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, FIRESTORE_HOST, Number(FIRESTORE_PORT));
  return { auth, db };
}

async function signedIn({ auth, db }, credential) {
  const { user } = await credential;
  const { claims } = await user.getIdTokenResult();
  return { auth, db, user, uid: user.uid, authTime: Number(claims.auth_time) };
}

const passwordDevice = email => {
  const device = client();
  return signedIn(device, signInWithEmailAndPassword(device.auth, email, PASSWORD));
};
const googleDevice = email => {
  const device = client();
  const token = JSON.stringify({ sub: `google-${email}`, email, email_verified: true });
  return signedIn(device, signInWithCredential(device.auth, GoogleAuthProvider.credential(token)));
};

async function passwordAccount() {
  const email = `owner-${++accounts}@example.test`;
  const { auth } = client();
  const { user } = await createUserWithEmailAndPassword(auth, email, PASSWORD);
  const response = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:update`, {
    method: 'POST',
    headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    body: JSON.stringify({ localId: user.uid, emailVerified: true }),
  });
  assert.equal(response.status, 200);
  await seed(db => setDoc(doc(db, 'invitations', email), { active: true, updatedAt: serverTimestamp() }));
  return email;
}

// auth_time has one-second resolution.
const laterSignIn = () => wait(2100);
const endOthers = device => setDoc(sessions(device), { validAfter: device.authTime });

async function assertVaultWorks(device) {
  await assertSucceeds(getDoc(header(device)));
  await assertSucceeds(getDocs(records(device)));
}

async function assertVaultRejected(device) {
  await assertFails(getDoc(header(device)));
  await assertFails(getDocs(records(device)));
  await assertFails(setDoc(record(device, 'c'), recordFields()));
  await assertFails(updateDoc(header(device), { salt: bytes(16, 7), nonce: bytes(24, 7) }));
}

for (const [provider, open] of [['password', passwordDevice], ['google.com', googleDevice]]) {
  test(`auth_time from an issued ${provider} token ends older sessions immediately`, async () => {
    const email = await passwordAccount();
    const lost = await open(email);
    await assertSucceeds(setDoc(header(lost), headerFields()));
    await assertSucceeds(setDoc(record(lost), recordFields()));

    await laterSignIn();
    const current = await open(email);
    assert.equal(current.uid, lost.uid);
    assert.ok(current.authTime > lost.authTime, `${current.authTime} > ${lost.authTime}`);
    await assertVaultWorks(lost);

    await assertSucceeds(endOthers(current));
    // The lost device still holds an unexpired token.
    await assertVaultRejected(lost);
    await assertFails(getDoc(doc(lost.db, 'invitations', email)));
    assert.equal((await assertSucceeds(getDoc(sessions(lost)))).data().validAfter, current.authTime);

    await assertVaultWorks(current);
    await assertSucceeds(setDoc(record(current, 'd'), recordFields()));

    // A new sign-in restores access.
    await laterSignIn();
    await assertVaultWorks(await open(email));
  });
}

// Production keeps the original sign-in time when a token is refreshed. The Auth emulator
// stores one last sign-in per account and gives it to every refreshed token, so it cannot
// reproduce this case. Mocked claims cover only the rule's side of it.
test('a refreshed token with its original sign-in time stays rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const device = authTime => ({
    uid: 'refreshed',
    db: environment.authenticatedContext('refreshed', {
      email: 'refreshed@example.test', email_verified: true, iat: now, auth_time: authTime,
      firebase: { sign_in_provider: 'google.com' },
    }).firestore(),
  });
  await seed(async db => {
    await setDoc(doc(db, 'approvedUsers', 'refreshed'), { active: true });
    await setDoc(doc(db, 'users', 'refreshed', 'vault', 'header'), headerFields());
    await setDoc(doc(db, 'users', 'refreshed', 'security', 'sessions'), { validAfter: now - 60 });
  });
  await assertVaultRejected(device(now - 61));
  await assertVaultWorks(device(now - 60));
});

test('an older session cannot sign out a newer one, and the cutoff only moves forward', async () => {
  const email = await passwordAccount();
  const older = await passwordDevice(email);
  await laterSignIn();
  const newer = await passwordDevice(email);
  const now = Math.floor(Date.now() / 1000);
  for (const data of [
    { validAfter: older.authTime }, { validAfter: now + 3600 }, { validAfter: String(newer.authTime) },
    { validAfter: newer.authTime, extra: true }, {},
  ]) await assertFails(setDoc(sessions(newer), data));

  await assertSucceeds(endOthers(newer));
  await assertFails(endOthers(older));
  await assertFails(endOthers(newer));
  await assertFails(deleteDoc(sessions(newer)));

  const stranger = await passwordDevice(await passwordAccount());
  await assertFails(getDoc(doc(stranger.db, 'users', newer.uid, 'security', 'sessions')));
  await assertFails(setDoc(doc(stranger.db, 'users', newer.uid, 'security', 'sessions'), { validAfter: stranger.authTime }));
});

test('ending other sessions requires a sign-in from the last five minutes', async () => {
  const claims = age => ({
    email: 'stale@example.test', email_verified: true, auth_time: Math.floor(Date.now() / 1000) - age,
    firebase: { sign_in_provider: 'google.com' },
  });
  await seed(db => setDoc(doc(db, 'approvedUsers', 'stale'), { active: true }));
  const attempt = token => setDoc(
    doc(environment.authenticatedContext('stale', token).firestore(), 'users', 'stale', 'security', 'sessions'),
    { validAfter: token.auth_time },
  );
  await assertFails(attempt(claims(360)));
  await assertSucceeds(attempt(claims(60)));
});

test('a revoked administrator loses access management', async () => {
  const email = await passwordAccount();
  const lost = await googleDevice(email);
  await seed(db => setDoc(doc(db, 'accessAdmin', 'owner'), { uid: lost.uid }));
  await assertSucceeds(getDocs(collection(lost.db, 'invitations')));
  await laterSignIn();
  const current = await googleDevice(email);
  await assertSucceeds(endOthers(current));
  await assertFails(getDoc(doc(lost.db, 'accessAdmin', 'owner')));
  await assertFails(getDocs(collection(lost.db, 'invitations')));
  await assertSucceeds(getDocs(collection(current.db, 'invitations')));
});

for (const approval of ['invitation', 'legacy']) {
  test(`vault operations stay within rule limits (${approval})`, async () => {
    const email = await passwordAccount();
    // Google sign-in also evaluates the administrator lookup.
    const device = await googleDevice(email);
    await seed(async db => {
      await setDoc(doc(db, 'accessAdmin', 'owner'), { uid: 'someone-else' });
      if (approval === 'legacy') {
        await deleteDoc(doc(db, 'invitations', email));
        await setDoc(doc(db, 'approvedUsers', device.uid), { active: true });
      }
    });
    await assertSucceeds(endOthers(device));

    const batch = writeBatch(device.db);
    batch.set(header(device), headerFields());
    batch.set(record(device, '0'), recordFields());
    await assertSucceeds(batch.commit());
    for (const digit of '1234567') await assertSucceeds(setDoc(record(device, digit), recordFields()));
    await assertSucceeds(updateDoc(record(device, '0'), {
      revision: 2, nonce: bytes(24, 2), ciphertext: bytes(17), updatedAt: serverTimestamp(),
    }));

    await assertSucceeds(updateDoc(header(device), {
      salt: bytes(16, 2), nonce: bytes(24, 2), ciphertext: bytes(48, 2),
    }));
    await assertSucceeds(updateDoc(header(device), {
      nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(40) },
    }));

    // Repairing a broken header is the costliest rule and must fit the expression limit.
    await seed(db => updateDoc(doc(db, 'users', device.uid, 'vault', 'header'), { salt: 'broken' }));
    await assertSucceeds(updateDoc(header(device), { repairing: true }));
    await assertSucceeds(setDoc(header(device), headerFields()));

    await assertSucceeds(updateDoc(header(device), { deleting: true }));
    await assertSucceeds(runTransaction(device.db, async tx => {
      await tx.get(header(device));
      for (const digit of '01234567') tx.delete(record(device, digit));
    }));
    await assertSucceeds(runTransaction(device.db, async tx => {
      await tx.get(header(device));
      tx.set(doc(device.db, 'users', device.uid, 'deletedVaults', 'a'.repeat(32)), { deletedAt: serverTimestamp() });
      tx.delete(header(device));
    }));
  });
}
