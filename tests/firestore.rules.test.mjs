import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  Bytes, Timestamp, collection, collectionGroup, deleteDoc, deleteField, doc, documentId,
  getDoc, getDocs, limit, orderBy, query, serverTimestamp, setDoc, updateDoc, writeBatch,
} from 'firebase/firestore';

const RECORD_ID = 'b'.repeat(32);
let environment;

before(async () => {
  environment = await initializeTestEnvironment({
    projectId: 'demo-password-vault',
    firestore: { rules: await readFile(new URL('../firestore.rules', import.meta.url), 'utf8') },
  });
});
beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, 'accessAdmin', 'owner'), { uid: 'admin' });
    await setDoc(doc(db, 'approvedUsers', 'alice'), { active: true });
    await setDoc(doc(db, 'approvedUsers', 'bob'), { active: true });
  });
});
after(() => environment?.cleanup());

const googleClaims = email => ({ email, email_verified: true, firebase: { sign_in_provider: 'google.com' } });
const as = (uid) => environment.authenticatedContext(uid, googleClaims(`${uid}@example.test`)).firestore();
const header = (db, uid = 'alice') => doc(db, 'users', uid, 'vault', 'header');
const records = (db, uid = 'alice') => collection(header(db, uid), 'records');
// What an open vault watches: observeRecords in web/src/sync/firebase.js.
const newest = db => query(records(db), orderBy('updatedAt', 'desc'), limit(1));
const record = (db, uid = 'alice') => doc(records(db, uid), RECORD_ID);
const bytes = (length, fill = 1) => Bytes.fromUint8Array(new Uint8Array(length).fill(fill));

function headerFields() {
  return {
    version: 1, vaultId: 'a'.repeat(32), salt: bytes(16), nonce: bytes(24),
    ciphertext: bytes(48), createdAt: serverTimestamp(),
  };
}

function recordFields(size = 80) {
  return {
    version: 1, revision: 1, nonce: bytes(24), ciphertext: bytes(size),
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  };
}

function nextRevision(size = 17) {
  return { revision: 2, nonce: bytes(24, 2), ciphertext: bytes(size), updatedAt: serverTimestamp() };
}

test('owner initializes a vault and lists revisions in synchronization order', async () => {
  const db = as('alice');
  assert.equal((await assertSucceeds(getDoc(header(db)))).exists(), false);
  const batch = writeBatch(db);
  batch.set(header(db), headerFields());
  batch.set(record(db), recordFields(32785));
  await assertSucceeds(batch.commit());

  await assertSucceeds(updateDoc(record(db), nextRevision()));
  const snapshot = await assertSucceeds(getDocs(query(records(db), orderBy('updatedAt'), orderBy(documentId()))));
  assert.equal(snapshot.size, 1);
  assert.equal(snapshot.docs[0].data().revision, 2);
  assert.equal(snapshot.docs[0].data().ciphertext.toUint8Array().length, 17);
  await assertSucceeds(setDoc(doc(records(db), 'c'.repeat(32)), recordFields()));
  const last = await assertSucceeds(getDocs(newest(db)));
  assert.deepEqual(last.docs.map(row => row.id), ['c'.repeat(32)]);
});

test('anonymous and different authenticated users cannot read or write the vault', async () => {
  const owner = as('alice');
  await setDoc(header(owner), headerFields());
  await setDoc(record(owner), recordFields());
  const anonymous = environment.unauthenticatedContext().firestore();
  const other = as('bob');

  for (const db of [anonymous, other]) {
    await assertFails(getDoc(header(db)));
    await assertFails(getDoc(record(db)));
    await assertFails(getDocs(records(db)));
    await assertFails(getDocs(newest(db)));
    await assertFails(setDoc(header(db, 'victim'), headerFields()));
    await assertFails(setDoc(doc(records(db), 'c'.repeat(32)), recordFields()));
    await assertFails(updateDoc(record(db), nextRevision()));
    await assertFails(deleteDoc(record(db)));
  }
  await assertFails(getDocs(collectionGroup(owner, 'records')));
  await assertFails(setDoc(doc(owner, 'users', 'alice'), { admin: true }));
});

test('header schema and immutable identity are enforced', async () => {
  const db = as('alice');
  const vault = header(db);
  for (const patch of [
    { salt: bytes(15) }, { nonce: bytes(25) }, { ciphertext: bytes(49) },
    { vaultId: 'not-opaque' }, { version: 2 }, { createdAt: Timestamp.fromMillis(0) },
    { ownerId: 'bob' }, { password: 'unexpected plaintext field' },
  ]) {
    await assertFails(setDoc(vault, { ...headerFields(), ...patch }));
  }
  const { salt, ...missingSalt } = headerFields();
  assert.ok(salt);
  await assertFails(setDoc(vault, missingSalt));
  await assertSucceeds(setDoc(vault, headerFields()));
  await assertFails(updateDoc(vault, { salt: bytes(16, 2) }));
  await assertFails(deleteDoc(vault));
});

test('records require an existing header, exact schema and bounded fields', async () => {
  const db = as('alice');
  const entry = record(db);
  await assertFails(setDoc(entry, recordFields()));
  await assertFails(getDoc(entry));
  await setDoc(header(db), headerFields());
  await assertFails(setDoc(doc(records(db), 'invalid-id'), recordFields()));
  for (const patch of [
    { revision: 0 }, { revision: 4294967296 }, { revision: 2 }, { revision: 1.5 },
    { version: '1' }, { nonce: bytes(23) }, { ciphertext: bytes(32786) },
    { ciphertext: bytes(16) }, { ciphertext: 'not bytes' }, { updatedAt: '2026-01-01' },
    { createdAt: Timestamp.fromMillis(0) }, { updatedAt: Timestamp.fromMillis(0) },
    { title: 'extra field' },
  ]) {
    await assertFails(setDoc(entry, { ...recordFields(), ...patch }));
  }
  await assertSucceeds(setDoc(entry, recordFields()));
});

test('only the approved owner can repair a broken header and its records', async () => {
  const owner = as('alice');
  const vault = header(owner);
  const entry = record(owner);
  await setDoc(vault, headerFields());
  await setDoc(entry, recordFields());
  await assertFails(updateDoc(vault, { repairing: true }));

  await environment.withSecurityRulesDisabled(async context => {
    const existing = header(context.firestore());
    await updateDoc(existing, { salt: bytes(16).toBase64() });
  });
  await assertFails(updateDoc(vault, { repairing: true }));
  await assertFails(setDoc(vault, { ...headerFields(), vaultId: 'c'.repeat(32) }));

  await environment.withSecurityRulesDisabled(async context => {
    await updateDoc(header(context.firestore()), { salt: deleteField() });
  });
  await assertFails(updateDoc(header(as('bob')), { repairing: true }));
  await assertFails(deleteDoc(entry));
  await assertSucceeds(updateDoc(vault, { repairing: true }));
  await assertFails(updateDoc(entry, nextRevision()));
  await assertFails(setDoc(doc(records(owner), 'c'.repeat(32)), recordFields()));
  await assertSucceeds(deleteDoc(entry));
  await assertSucceeds(setDoc(vault, { ...headerFields(), vaultId: 'c'.repeat(32) }));
  const repaired = (await getDoc(vault)).data();
  assert.equal(repaired.vaultId, 'c'.repeat(32));
  assert.equal(repaired.repairing, undefined);
  await assertSucceeds(setDoc(entry, recordFields()));
  await assertFails(updateDoc(vault, { repairing: true }));
});

test('vault names are encrypted and deleted vault IDs cannot be restored by stale devices', async () => {
  const db = as('alice');
  const vault = header(db);
  const name = { revision: 1, nonce: bytes(24), ciphertext: bytes(40) };
  const marker = doc(db, 'users', 'alice', 'deletedVaults', 'a'.repeat(32));
  await assertFails(setDoc(vault, { ...headerFields(), name: 'plaintext' }));
  await assertSucceeds(setDoc(vault, { ...headerFields(), nameEnvelope: name }));
  await assertFails(updateDoc(vault, { nameEnvelope: { ...name, revision: 2 } }));
  await assertSucceeds(updateDoc(vault, { nameEnvelope: { ...name, revision: 2, nonce: bytes(24, 2) } }));
  await assertFails(setDoc(marker, { deletedAt: serverTimestamp() }));
  await updateDoc(vault, { deleting: true });
  const batch = writeBatch(db);
  batch.set(marker, { deletedAt: serverTimestamp() });
  batch.delete(vault);
  await assertSucceeds(batch.commit());
  assert.equal((await getDoc(marker)).exists(), true);
  await assertFails(getDoc(doc(as('bob'), 'users', 'alice', 'deletedVaults', 'a'.repeat(32))));
  await assertFails(deleteDoc(marker));
  await assertFails(setDoc(vault, headerFields()));
  await assertSucceeds(setDoc(vault, { ...headerFields(), vaultId: 'f'.repeat(32) }));
});

const recoveryFields = (fill = 1) => ({
  version: 2, salt: bytes(16, fill), nonce: bytes(24, fill), ciphertext: bytes(48, fill),
});
const nextWrapper = (fill = 2) => ({ salt: bytes(16, fill), nonce: bytes(24, fill), ciphertext: bytes(48, fill) });

test('a recovery wrapper is optional, exactly shaped and readable only by the verified owner', async () => {
  const db = as('alice');
  const vault = header(db);
  const { salt, ...withoutSalt } = recoveryFields();
  assert.ok(salt);
  for (const recovery of [
    { ...recoveryFields(), version: 1 }, { ...recoveryFields(), version: '2' }, { ...recoveryFields(), salt: bytes(15) },
    { ...recoveryFields(), nonce: bytes(25) }, { ...recoveryFields(), ciphertext: bytes(49) },
    { ...recoveryFields(), code: 'HSGF-SHSG-9GK8-KHGS-HSG6-WHSG' }, withoutSalt, 'text', null, {},
  ]) {
    await assertFails(setDoc(vault, { ...headerFields(), recovery }));
  }
  await assertSucceeds(setDoc(vault, { ...headerFields(), recovery: recoveryFields() }));
  await assertSucceeds(getDoc(vault));
  const unverified = environment.authenticatedContext('alice', {
    ...googleClaims('alice@example.test'), email_verified: false,
  }).firestore();
  for (const other of [as('bob'), unverified, environment.unauthenticatedContext().firestore()]) {
    await assertFails(getDoc(header(other)));
    await assertFails(updateDoc(header(other), { ...nextWrapper(), recovery: recoveryFields(2) }));
  }
});

test('a recovery wrapper changes only with the password wrapper and is never dropped', async () => {
  const db = as('alice');
  const vault = header(db);
  await setDoc(vault, headerFields());
  await assertFails(updateDoc(vault, { recovery: recoveryFields() }));
  await assertSucceeds(updateDoc(vault, { ...nextWrapper(2), recovery: recoveryFields() }));

  await assertFails(updateDoc(vault, { recovery: recoveryFields(2) }));
  await assertFails(updateDoc(vault, { recovery: deleteField() }));
  await assertFails(updateDoc(vault, { ...nextWrapper(3), recovery: deleteField() }));
  await assertFails(updateDoc(vault, { ...nextWrapper(3), 'recovery.ciphertext': bytes(48, 2) }));
  await assertFails(updateDoc(vault, { ...nextWrapper(3), recovery: { ...recoveryFields(2), nonce: bytes(24, 1) } }));
  await assertSucceeds(updateDoc(vault, { ...nextWrapper(3), recovery: recoveryFields(2) }));

  // Earlier releases rewrite only the password wrapper and the name, so the recovery wrapper survives them.
  await assertSucceeds(updateDoc(vault, nextWrapper(4)));
  await assertSucceeds(updateDoc(vault, { nameEnvelope: { revision: 1, nonce: bytes(24, 4), ciphertext: bytes(20) } }));
  const { recovery, ciphertext } = (await getDoc(vault)).data();
  assert.ok(recovery.ciphertext.isEqual(bytes(48, 2)) && ciphertext.isEqual(bytes(48, 4)));
  await assertSucceeds(updateDoc(vault, { deleting: true }));
});

test('updates validate the full document and require a new nonce and the next revision', async () => {
  const db = as('alice');
  await setDoc(header(db), headerFields());
  const entry = record(db);
  await setDoc(entry, recordFields());
  for (const patch of [
    { revision: 1 }, { revision: 3 }, { revision: -1 }, { nonce: bytes(24) },
    { nonce: deleteField() }, { ciphertext: deleteField() }, { ciphertext: bytes(32786) },
    { createdAt: serverTimestamp() }, { updatedAt: Timestamp.fromMillis(0) },
    { ownerId: 'bob' }, { isAdmin: true },
  ]) {
    await assertFails(updateDoc(entry, { ...nextRevision(), ...patch }));
  }
  await assertFails(deleteDoc(entry));
  await assertSucceeds(updateDoc(entry, nextRevision()));
});

test('approval is private, administrator-managed and required even for the vault owner', async () => {
  const guest = as('guest');
  await assertFails(setDoc(doc(guest, 'approvedUsers', 'guest'), { active: true }));
  await assertFails(getDoc(doc(guest, 'approvedUsers', 'alice')));
  const owner = as('alice');
  await assertSucceeds(setDoc(header(owner), headerFields()));
  await assertSucceeds(setDoc(record(owner), recordFields()));
  await environment.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), 'approvedUsers', 'alice'), { active: false }));
  await assertSucceeds(getDoc(doc(owner, 'approvedUsers', 'alice')));
  await assertFails(getDoc(header(owner)));
  await assertFails(getDocs(records(owner)));
  await assertFails(updateDoc(record(owner), nextRevision()));
});

test('only the verified Google owner can manage or list email invitations', async () => {
  const ownerEmail = 'owner@example.test';
  const admin = environment.authenticatedContext('admin', googleClaims(ownerEmail)).firestore();
  const impostor = environment.authenticatedContext('impostor', { ...googleClaims(ownerEmail), email_verified: false }).firestore();
  const passwordUser = environment.authenticatedContext('password', {
    ...googleClaims(ownerEmail), firebase: { sign_in_provider: 'password' },
  }).firestore();
  const invite = db => doc(db, 'invitations', 'alice@example.test');
  const grant = () => ({ active: true, updatedAt: serverTimestamp() });
  await assertSucceeds(getDoc(doc(admin, 'accessAdmin', 'owner')));
  for (const db of [admin, impostor, passwordUser, as('bob')]) {
    await assertFails(setDoc(doc(db, 'accessAdmin', 'owner'), { uid: 'bob' }));
    await assertFails(deleteDoc(doc(db, 'accessAdmin', 'owner')));
  }
  const sameEmail = environment.authenticatedContext('other-uid', googleClaims(ownerEmail)).firestore();
  await assertFails(getDocs(collection(sameEmail, 'invitations')));
  await assertFails(getDoc(doc(sameEmail, 'accessAdmin', 'owner')));
  const unverifiedAdmin = environment.authenticatedContext('admin', {
    ...googleClaims(ownerEmail), email_verified: false,
  }).firestore();
  await assertFails(getDocs(collection(unverifiedAdmin, 'invitations')));
  const passwordAdmin = environment.authenticatedContext('admin', {
    ...googleClaims(ownerEmail), firebase: { sign_in_provider: 'password' },
  }).firestore();
  await assertFails(getDocs(collection(passwordAdmin, 'invitations')));
  await assertSucceeds(setDoc(invite(admin), grant()));
  await assertSucceeds(getDocs(collection(admin, 'invitations')));
  await assertSucceeds(getDoc(invite(as('alice'))));
  for (const db of [impostor, passwordUser, as('bob')]) {
    await assertFails(getDoc(doc(db, 'accessAdmin', 'owner')));
    await assertFails(setDoc(invite(db), grant()));
    await assertFails(getDocs(collection(db, 'invitations')));
    await assertFails(getDoc(invite(db)));
  }
  await assertFails(setDoc(doc(admin, 'invitations', 'invalid-address'), grant()));
  await assertFails(setDoc(invite(admin), { ...grant(), extra: 'unexpected' }));
  await assertSucceeds(setDoc(header(as('alice')), headerFields()));
  await assertSucceeds(setDoc(invite(admin), { active: false, updatedAt: serverTimestamp() }));
  await assertFails(getDoc(header(as('alice'))));
  await environment.withSecurityRulesDisabled(context =>
    deleteDoc(doc(context.firestore(), 'accessAdmin', 'owner')));
  await assertFails(getDocs(collection(admin, 'invitations')));
  await assertFails(setDoc(doc(admin, 'accessAdmin', 'owner'), { uid: 'admin' }));
});

test('email/password access requires verified email and an active invitation', async () => {
  const passwordClaims = { email: 'CUSTOMER@example.test', email_verified: true,
    firebase: { sign_in_provider: 'password' } };
  const verified = environment.authenticatedContext('customer', passwordClaims).firestore();
  const unverified = environment.authenticatedContext('customer', {
    ...passwordClaims, email_verified: false,
  }).firestore();
  const invitation = db => doc(db, 'invitations', 'customer@example.test');
  await assertFails(setDoc(header(verified, 'customer'), headerFields()));
  await environment.withSecurityRulesDisabled(context => setDoc(invitation(context.firestore()), { active: true }));
  await assertFails(getDoc(invitation(unverified)));
  await assertFails(getDoc(header(unverified, 'customer')));
  await assertSucceeds(getDoc(invitation(verified)));
  await assertSucceeds(setDoc(header(verified, 'customer'), headerFields()));
  await assertFails(getDoc(header(verified, 'alice')));
  await environment.withSecurityRulesDisabled(context => setDoc(invitation(context.firestore()), { active: false }));
  await assertFails(getDoc(header(verified, 'customer')));
});

test('an invited user can record first access once without changing the invitation', async () => {
  const admin = environment.authenticatedContext('admin', googleClaims('owner@example.test')).firestore();
  const invitation = db => doc(db, 'invitations', 'alice@example.test');
  const firstAccessAt = () => serverTimestamp();
  await assertFails(setDoc(invitation(admin), { active: true, updatedAt: serverTimestamp(), firstAccessAt: firstAccessAt() }));
  await assertSucceeds(setDoc(invitation(admin), { active: false, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(invitation(as('alice')), { firstAccessAt: firstAccessAt() }));
  await assertSucceeds(updateDoc(invitation(admin), { active: true, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(invitation(as('bob')), { firstAccessAt: firstAccessAt() }));
  await assertFails(updateDoc(invitation(as('alice')), { firstAccessAt: firstAccessAt(), active: false }));
  await assertSucceeds(updateDoc(invitation(as('alice')), { firstAccessAt: firstAccessAt() }));
  const first = (await getDoc(invitation(admin))).data().firstAccessAt;
  await assertFails(updateDoc(invitation(as('alice')), { firstAccessAt: firstAccessAt() }));
  await assertFails(updateDoc(invitation(admin), { firstAccessAt: deleteField(), updatedAt: serverTimestamp() }));
  await assertSucceeds(updateDoc(invitation(admin), { active: false, updatedAt: serverTimestamp() }));
  assert.ok((await getDoc(invitation(admin))).data().firstAccessAt.isEqual(first));
});

test('the owner deletes only a revoked person, who stays without access until a new invitation', async () => {
  const admin = environment.authenticatedContext('admin', googleClaims('owner@example.test')).firestore();
  const alice = as('alice'); // Has an active legacy approval too.
  const at = (db, name, id = 'alice@example.test') => doc(db, name, id);
  const grant = active => ({ active, updatedAt: serverTimestamp() });
  const remove = (db, id) => {
    const batch = writeBatch(db);
    batch.delete(at(db, 'invitations', id));
    batch.set(at(db, 'removedAccess', id), { deletedAt: serverTimestamp() });
    return batch.commit();
  };
  await assertSucceeds(setDoc(at(admin, 'invitations'), grant(true)));
  await assertSucceeds(updateDoc(at(alice, 'invitations'), { firstAccessAt: serverTimestamp() }));
  await assertSucceeds(setDoc(header(alice), headerFields()));
  await assertFails(remove(admin)); // Still has access.
  await assertSucceeds(setDoc(at(admin, 'invitations'), grant(false), { merge: true }));
  const passwordAdmin = environment.authenticatedContext('admin', {
    ...googleClaims('owner@example.test'), firebase: { sign_in_provider: 'password' },
  }).firestore();
  for (const db of [alice, as('bob'), passwordAdmin]) await assertFails(remove(db));
  await assertFails(deleteDoc(at(admin, 'invitations'))); // Never without the mark.
  await assertFails(setDoc(at(admin, 'removedAccess'), { deletedAt: serverTimestamp() }));
  await assertSucceeds(remove(admin));

  await assertFails(getDoc(header(alice)));
  await assertFails(getDoc(doc(alice, 'approvedUsers', 'alice')));
  await assertFails(setDoc(at(alice, 'invitations'), grant(true)));
  await assertFails(updateDoc(at(alice, 'invitations'), { firstAccessAt: serverTimestamp() }));
  for (const db of [alice, admin]) await assertFails(getDoc(at(db, 'removedAccess')));
  await assertFails(deleteDoc(at(alice, 'removedAccess')));
  await environment.withSecurityRulesDisabled(async context => // The vault stays.
    assert.equal((await getDoc(header(context.firestore()))).exists(), true));

  await assertSucceeds(setDoc(at(admin, 'invitations'), grant(true), { merge: true }));
  assert.equal('firstAccessAt' in (await getDoc(at(admin, 'invitations'))).data(), false);
  await assertSucceeds(getDoc(header(alice)));
  await assertSucceeds(setDoc(at(admin, 'invitations'), grant(false), { merge: true }));
  await assertSucceeds(remove(admin)); // Again, over the old mark.

  await assertSucceeds(setDoc(at(admin, 'invitations', 'owner@example.test'), grant(false)));
  await assertFails(remove(admin, 'owner@example.test'));
  await assertFails(deleteDoc(doc(admin, 'approvedUsers', 'bob')));
  await assertSucceeds(updateDoc(doc(admin, 'approvedUsers', 'bob'), { active: false }));
  await assertFails(deleteDoc(doc(as('bob'), 'approvedUsers', 'bob')));
  await assertSucceeds(deleteDoc(doc(admin, 'approvedUsers', 'bob')));
  await assertSucceeds(getDoc(doc(as('bob'), 'approvedUsers', 'bob'))); // Reads that there is none.
  await assertFails(getDoc(header(as('bob'), 'bob')));
});

test('only the vault owner can rewrap and delete a marked cloud vault', async () => {
  const owner = as('alice');
  const other = as('bob');
  const head = header(owner);
  await assertSucceeds(setDoc(head, headerFields()));
  await assertSucceeds(setDoc(record(owner), recordFields()));
  const wrapper = { salt: bytes(16, 2), nonce: bytes(24, 2), ciphertext: bytes(48, 2) };
  await assertFails(updateDoc(header(other), wrapper));
  await assertFails(updateDoc(head, { ...wrapper, vaultId: 'c'.repeat(32) }));
  await assertSucceeds(updateDoc(head, wrapper));
  await assertFails(deleteDoc(record(owner)));
  await assertFails(updateDoc(header(other), { deleting: true }));
  await assertSucceeds(updateDoc(head, { deleting: true }));
  await assertFails(updateDoc(head, wrapper));
  await assertFails(updateDoc(record(owner), nextRevision()));
  await assertFails(deleteDoc(record(other)));
  await assertSucceeds(deleteDoc(record(owner)));
  await assertSucceeds(deleteDoc(head));
});

test('the uploads of the Android app in the background follow the same rules', async () => {
  // The requests come from BackgroundSyncTest.kt, which checks that CloudPush.kt sends exactly these.
  const { header: saved, ...requests } = JSON.parse(await readFile(new URL('fixtures/background-sync.json', import.meta.url), 'utf8'));
  const db = as('alice');
  const id = requests['create read'].body.documents[1].split('/').at(-1);
  const stored = async () => (await getDoc(doc(records(db), id))).data();
  const decode = text => Bytes.fromBase64String(text.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
  const { vaultId, salt, nonce, ciphertext } = saved;
  await setDoc(header(db), { version: 1, vaultId, salt: decode(salt), nonce: decode(nonce), ciphertext: decode(ciphertext), createdAt: serverTimestamp() });

  const encode = part => Buffer.from(JSON.stringify(part)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const tokenOf = uid => `${encode({ alg: 'none' })}.${encode({ iss: 'https://securetoken.google.com/demo-password-vault',
    aud: 'demo-password-vault', sub: uid, user_id: uid, iat: now, exp: now + 3600, ...googleClaims(`${uid}@example.test`) })}.`;
  const { host, port } = environment.emulators.firestore;
  let times;
  const send = async (name, uid = 'alice') => {
    const { method, body } = requests[name];
    const text = JSON.stringify(body).replaceAll('projects/hirz-bd58e/', 'projects/demo-password-vault/')
      .replaceAll('"HEADER_TIME"', () => JSON.stringify(times.header)).replaceAll('"RECORD_TIME"', () => JSON.stringify(times.record));
    const response = await fetch(`http://${host}:${port}/v1/projects/demo-password-vault/databases/(default)/documents:${method}`,
      { method: 'POST', headers: { Authorization: `Bearer ${tokenOf(uid)}` }, body: text });
    const answer = await response.json();
    if (method === 'batchGet' && response.ok) {
      const time = name => answer.find(row => row.found?.name.endsWith(name))?.found.updateTime;
      times = { header: time('/vault/header'), record: time(id) };
    }
    return response.status;
  };

  assert.equal(await send('create read', 'bob'), 403);
  assert.equal(await send('create read'), 200);
  assert.equal(await send('create end'), 200);
  const first = await stored();
  assert.equal(first.revision, 1);
  assert.ok(first.createdAt.isEqual(first.updatedAt));
  assert.equal(await send('update read'), 200);
  assert.equal(await send('update end'), 200);
  const second = await stored();
  assert.equal(second.revision, 2);
  assert.ok(second.createdAt.isEqual(first.createdAt) && second.updatedAt.valueOf() > first.updatedAt.valueOf());

  // What has changed since the look is never written: the record, one that exists already, and the header.
  assert.notEqual(await send('update end'), 200);
  assert.notEqual(await send('create end'), 200);
  // The rules refuse an older version too.
  await send('update read');
  assert.equal(await send('update end'), 403);
  assert.deepEqual(await stored(), second);
  await environment.withSecurityRulesDisabled(context => deleteDoc(record(context.firestore())));
  await send('create read');
  await environment.withSecurityRulesDisabled(context => updateDoc(header(context.firestore()), { salt: decode('A'.repeat(22)) }));
  assert.equal(await send('create end'), 400);
  assert.equal(await stored(), undefined);

  // Nothing is written while the vault is being deleted.
  await updateDoc(header(db), { deleting: true });
  await send('create read');
  assert.equal(await send('create end'), 403);
});
