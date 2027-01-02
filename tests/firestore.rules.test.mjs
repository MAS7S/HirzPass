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

// Several vaults under one account: the first one stays where every released app looks for it, further ones stand beside it.
const FURTHER = 'd'.repeat(32);
const further = (db, id = FURTHER, uid = 'alice') => doc(db, 'users', uid, 'vaults', id);
const furtherRecord = (db, id = RECORD_ID, vault = FURTHER) => doc(collection(further(db, vault), 'records'), id);
const vaultList = (db, uid = 'alice') => query(collection(db, 'users', uid, 'vaults'), limit(20));
const furtherFields = (vaultId = FURTHER) => ({ ...headerFields(), vaultId });
const unchecked = work => environment.withSecurityRulesDisabled(context => work(context.firestore()));
const exists = async reference => {
  let found;
  await unchecked(async db => { found = (await getDoc(doc(db, reference.path))).exists(); });
  return found;
};
const everything = async paths => {
  const found = {};
  await unchecked(async db => { for (const path of paths) found[path] = (await getDoc(doc(db, path))).data(); });
  return found;
};
async function twoVaults() {
  const db = as('alice');
  await assertSucceeds(setDoc(header(db), headerFields()));
  const batch = writeBatch(db);
  batch.set(further(db), { ...furtherFields(), recovery: recoveryFields(), nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(40) } });
  batch.set(furtherRecord(db), recordFields());
  await assertSucceeds(batch.commit());
  return db;
}

test('a further vault has the same fields, checks and fixed identity as the first one', async () => {
  const db = as('alice');
  await setDoc(header(db), headerFields());
  const vault = further(db);
  const { salt, ...missingSalt } = furtherFields();
  assert.ok(salt);
  for (const fields of [
    missingSalt,
    ...[
      { salt: bytes(15) }, { nonce: bytes(25) }, { ciphertext: bytes(49) }, { version: 2 },
      { createdAt: Timestamp.fromMillis(0) }, { ownerId: 'bob' }, { name: 'plaintext' }, { deleting: true }, { repairing: true },
      { recovery: { ...recoveryFields(), version: 1 } }, { nameEnvelope: 'plaintext' },
      { vaultId: 'e'.repeat(32) }, // The document is named after its vault.
    ].map(patch => ({ ...furtherFields(), ...patch })),
  ]) await assertFails(setDoc(vault, fields));
  await assertFails(setDoc(further(db, 'not-opaque'), furtherFields('not-opaque')));
  await assertSucceeds(setDoc(vault, furtherFields()));

  await assertFails(setDoc(vault, { ...furtherFields(), ...nextWrapper(2) })); // Nobody creates it a second time.
  for (const patch of [
    { salt: bytes(16, 2) }, { ...nextWrapper(2), salt: bytes(16) }, { ...nextWrapper(2), nonce: bytes(24) },
    { ...nextWrapper(2), vaultId: 'e'.repeat(32) }, { ...nextWrapper(2), createdAt: serverTimestamp() },
    { recovery: recoveryFields() }, { ...nextWrapper(2), deleting: true }, { deleting: false }, { repairing: true }, { name: 'plaintext' },
    { nameEnvelope: { revision: 2, nonce: bytes(24), ciphertext: bytes(40) } },
  ]) await assertFails(updateDoc(vault, patch));
  await assertSucceeds(updateDoc(vault, { ...nextWrapper(2), recovery: recoveryFields() }));
  await assertFails(updateDoc(vault, { ...nextWrapper(3), recovery: deleteField() }));
  await assertSucceeds(updateDoc(vault, { ...nextWrapper(3), recovery: recoveryFields(2) }));
  await assertSucceeds(updateDoc(vault, { nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(40) } }));
  await assertFails(updateDoc(vault, { nameEnvelope: { revision: 2, nonce: bytes(24), ciphertext: bytes(40) } }));
  await assertSucceeds(updateDoc(vault, { nameEnvelope: { revision: 2, nonce: bytes(24, 2), ciphertext: bytes(40) } }));
  await assertFails(deleteDoc(vault));
});

test('the records of a further vault follow the rules of the first one', async () => {
  const db = as('alice');
  await setDoc(header(db), headerFields());
  const entry = furtherRecord(db);
  await assertFails(setDoc(entry, recordFields())); // The first vault does not open a place for them.
  await assertFails(getDoc(entry));
  await setDoc(further(db), furtherFields());
  await assertFails(setDoc(furtherRecord(db, 'invalid-id'), recordFields()));
  for (const patch of [
    { revision: 0 }, { revision: 2 }, { version: '1' }, { nonce: bytes(23) }, { ciphertext: bytes(16) }, { ciphertext: bytes(32786) },
    { createdAt: Timestamp.fromMillis(0) }, { updatedAt: Timestamp.fromMillis(0) }, { title: 'extra field' },
  ]) await assertFails(setDoc(entry, { ...recordFields(), ...patch }));
  await assertSucceeds(setDoc(entry, recordFields(32785)));
  for (const patch of [{ revision: 1 }, { revision: 3 }, { nonce: bytes(24) }, { createdAt: serverTimestamp() }, { ownerId: 'bob' }]) {
    await assertFails(updateDoc(entry, { ...nextRevision(), ...patch }));
  }
  await assertSucceeds(updateDoc(entry, nextRevision()));
  await assertSucceeds(setDoc(furtherRecord(db, 'c'.repeat(32)), recordFields()));
  const inside = collection(further(db), 'records');
  const all = await assertSucceeds(getDocs(query(inside, orderBy('updatedAt'), orderBy(documentId()))));
  assert.deepEqual(all.docs.map(row => row.id), [RECORD_ID, 'c'.repeat(32)]);
  const last = await assertSucceeds(getDocs(query(inside, orderBy('updatedAt', 'desc'), limit(1))));
  assert.deepEqual(last.docs.map(row => row.id), ['c'.repeat(32)]);
  assert.equal((await getDocs(records(db))).size, 0); // Nothing of it shows up in the first vault.
  await assertFails(deleteDoc(entry));

  // A vault that is marked keeps its records as they are, and only the marker for its deletion lets them go.
  await unchecked(raw => updateDoc(further(raw), { repairing: true }));
  await assertFails(updateDoc(entry, { ...nextRevision(), revision: 3, nonce: bytes(24, 3) }));
  await assertFails(setDoc(furtherRecord(db, 'e'.repeat(32)), recordFields()));
  await assertFails(deleteDoc(entry));
  await unchecked(raw => updateDoc(further(raw), { repairing: deleteField() }));
  await assertSucceeds(updateDoc(further(db), { deleting: true }));
  await assertFails(updateDoc(further(db), { deleting: deleteField() }));
  await assertFails(updateDoc(further(db), { deleting: false }));
  await assertFails(updateDoc(entry, { ...nextRevision(), revision: 3, nonce: bytes(24, 3) }));
  await assertFails(setDoc(furtherRecord(db, 'e'.repeat(32)), recordFields()));
  await assertFails(updateDoc(further(db), nextWrapper(2)));
  await assertFails(updateDoc(further(db), { nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(40) } }));
  await assertSucceeds(deleteDoc(entry));
  await assertSucceeds(deleteDoc(further(db)));
});

test('only a marked further vault is deleted, with nothing of another vault, and never comes back', async () => {
  const gone = (db, id) => doc(db, 'users', 'alice', 'deletedVaults', id);
  const forGood = (db, place, id) => {
    const batch = writeBatch(db);
    batch.set(gone(db, id), { deletedAt: serverTimestamp() });
    batch.delete(place);
    return batch.commit();
  };
  const other = 'e'.repeat(32);
  for (const first of [true, false]) { // Also when the first vault went before.
    await environment.clearFirestore();
    await unchecked(raw => setDoc(doc(raw, 'approvedUsers', 'alice'), { active: true }));
    const db = await twoVaults();
    await assertSucceeds(setDoc(further(db, other), furtherFields(other)));
    await assertSucceeds(setDoc(furtherRecord(db, RECORD_ID, other), recordFields()));
    if (!first) await unchecked(raw => deleteDoc(header(raw)));
    const paths = [header(db).path, record(db).path, further(db, other).path, furtherRecord(db, RECORD_ID, other).path];
    const before = await everything(paths);

    await assertFails(deleteDoc(furtherRecord(db)));
    await assertFails(deleteDoc(further(db)));
    await assertFails(forGood(db, further(db), FURTHER));
    await assertSucceeds(updateDoc(further(db), { deleting: true }));
    // The marker of one vault frees nothing of another one.
    await assertFails(deleteDoc(record(db)));
    await assertFails(deleteDoc(furtherRecord(db, RECORD_ID, other)));
    await assertFails(deleteDoc(further(db, other)));
    await assertFails(setDoc(gone(db, FURTHER), { deletedAt: serverTimestamp() })); // Its document goes in the same write.
    await assertFails(forGood(db, further(db), other));
    await assertFails(setDoc(gone(db, other), { deletedAt: serverTimestamp() }));
    await assertSucceeds(deleteDoc(furtherRecord(db)));
    await assertSucceeds(forGood(db, further(db), FURTHER));

    await assertFails(setDoc(further(db), furtherFields()));
    if (!first) await assertFails(setDoc(header(db), furtherFields()));
    assert.deepEqual(await everything(paths), before);
  }
  // Without the note, as for "cloud only", it can be linked again.
  const db = as('alice');
  await assertSucceeds(updateDoc(further(db, other), { deleting: true }));
  await assertSucceeds(deleteDoc(furtherRecord(db, RECORD_ID, other)));
  await assertSucceeds(deleteDoc(further(db, other)));
  await assertSucceeds(setDoc(header(db), furtherFields(other)));
});

test('the owner finishes a deletion that stopped half way without opening the vault, in both places', async () => {
  for (const [place, item, beside] of [[header, record, further], [further, furtherRecord, header]]) {
    await environment.clearFirestore();
    await unchecked(raw => setDoc(doc(raw, 'approvedUsers', 'alice'), { active: true }));
    const db = await twoVaults();
    await assertSucceeds(setDoc(record(db), recordFields()));
    const other = beside === header ? [header(db).path, record(db).path] : [further(db).path, furtherRecord(db).path];
    const before = await everything(other);
    const rest = query(collection(place(db), 'records'), limit(8)); // As clearVaultRecords in web/src/sync/firebase.js.
    await assertFails(deleteDoc(item(db))); // Nothing goes from a vault without the mark.
    await assertFails(deleteDoc(place(db)));
    await assertSucceeds(updateDoc(place(db), { deleting: true }));
    await assertFails(updateDoc(place(db), { deleting: deleteField() }));

    // A later visit: the list shows the mark, and the mark and the records are all that it needs.
    assert.equal((await assertSucceeds(getDoc(place(db)))).data().deleting, true);
    const page = await assertSucceeds(getDocs(rest));
    assert.equal(page.size, 1);
    for (const path of [place(db).path, page.docs[0].ref.path]) await assertFails(deleteDoc(doc(as('bob'), path)));
    const batch = writeBatch(db);
    for (const row of page.docs) batch.delete(row.ref);
    await assertSucceeds(batch.commit());
    await assertSucceeds(deleteDoc(place(db))); // Without a note in `deletedVaults`.

    // Another device that comes too late may ask whether the vault is there, but not for its records.
    await assertFails(getDocs(rest));
    assert.equal((await assertSucceeds(getDoc(place(db)))).exists(), false);
    assert.deepEqual(await everything(other), before);
  }
});

test('nobody but its approved owner reads, lists or writes a further vault', async () => {
  const owner = await twoVaults();
  await assertSucceeds(getDoc(further(owner)));
  const list = await assertSucceeds(getDocs(vaultList(owner)));
  assert.deepEqual(list.docs.map(row => row.id), [FURTHER]);
  await assertFails(getDocs(collection(owner, 'users', 'alice', 'vaults'))); // A list has to say where it ends.
  await assertFails(getDocs(query(collection(owner, 'users', 'alice', 'vaults'), limit(21))));

  await unchecked(async db => {
    await setDoc(doc(db, 'invitations', 'invited@example.test'), { active: true });
    await setDoc(header(db, 'bob'), headerFields());
  });
  const claims = googleClaims('alice@example.test');
  const strangers = {
    'another approved account': as('bob'),
    'another invited account': as('invited'),
    'the administrator': environment.authenticatedContext('admin', googleClaims('owner@example.test')).firestore(),
    'somebody who is not signed in': environment.unauthenticatedContext().firestore(),
    'the same account with an unverified address': environment.authenticatedContext('alice', { ...claims, email_verified: false }).firestore(),
    'the same address in another account': environment.authenticatedContext('other-uid', claims).firestore(),
  };
  const refuses = async (db, name) => {
    const refused = async work => assert.equal((await assertFails(work)).code, 'permission-denied', name);
    await refused(getDoc(further(db)));
    await refused(getDocs(vaultList(db)));
    await refused(getDoc(furtherRecord(db)));
    await refused(getDocs(collection(further(db), 'records')));
    await refused(setDoc(further(db, 'e'.repeat(32)), furtherFields('e'.repeat(32))));
    await refused(updateDoc(further(db), nextWrapper(2)));
    await refused(updateDoc(further(db), { nameEnvelope: { revision: 2, nonce: bytes(24, 2), ciphertext: bytes(40) } }));
    await refused(deleteDoc(further(db)));
    await refused(setDoc(furtherRecord(db, 'c'.repeat(32)), recordFields()));
    await refused(updateDoc(furtherRecord(db), nextRevision()));
    await refused(deleteDoc(furtherRecord(db)));
    await refused(updateDoc(further(db), { deleting: true }));
    // Nor does anybody else finish a deletion that its owner began.
    await unchecked(raw => updateDoc(further(raw), { deleting: true }));
    await refused(deleteDoc(furtherRecord(db)));
    await refused(deleteDoc(further(db)));
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', 'alice', 'deletedVaults', FURTHER), { deletedAt: serverTimestamp() });
    batch.delete(further(db));
    await refused(batch.commit());
    await unchecked(raw => updateDoc(further(raw), { deleting: deleteField() }));
  };
  const paths = [further(owner).path, furtherRecord(owner).path];
  const before = await everything(paths);
  for (const [name, db] of Object.entries(strangers)) await refuses(db, name);
  await assertFails(getDocs(query(collectionGroup(as('bob'), 'vaults'), limit(20))));
  await unchecked(db => setDoc(doc(db, 'approvedUsers', 'alice'), { active: false }));
  await refuses(owner, 'the owner after the approval was withdrawn');
  assert.deepEqual(await everything(paths), before);
});

test('a further vault needs a first one, and one vault is never in both places', async () => {
  const db = as('alice');
  const first = 'a'.repeat(32);
  await assertFails(setDoc(further(db), furtherFields())); // The next vault of an empty account is the first one.

  // Both places in one write, in either order.
  for (const turned of [false, true]) {
    const batch = writeBatch(db);
    const writes = [[header(db), headerFields()], [further(db, first), furtherFields(first)]];
    for (const [place, fields] of turned ? writes.reverse() : writes) batch.set(place, fields);
    await assertFails(batch.commit());
    assert.equal(await exists(header(db)) || await exists(further(db, first)), false);
  }
  // Two devices at the same moment.
  const other = as('alice');
  for (let round = 0; round < 10; round += 1) {
    const id = round.toString(16).padStart(32, '0');
    await Promise.allSettled([setDoc(header(db), { ...headerFields(), vaultId: id }), setDoc(further(other, id), furtherFields(id))]);
    assert.equal(await exists(further(db, id)), false);
    if (!await exists(header(db))) await assertSucceeds(setDoc(header(db), { ...headerFields(), vaultId: id })); // Both can be refused once.
    await unchecked(raw => deleteDoc(header(raw)));
  }

  const batch = writeBatch(db); // Two different vaults may begin together.
  batch.set(header(db), headerFields());
  batch.set(further(db), furtherFields());
  await assertSucceeds(batch.commit());
  await assertFails(setDoc(further(db, first), furtherFields(first)));

  // The first vault is deleted as today. It does not come back in the other place, nor the other vault in the first place.
  await assertSucceeds(updateDoc(header(db), { deleting: true }));
  const deletion = writeBatch(db);
  deletion.set(doc(db, 'users', 'alice', 'deletedVaults', first), { deletedAt: serverTimestamp() });
  deletion.delete(header(db));
  await assertSucceeds(deletion.commit());
  await assertFails(setDoc(header(db), furtherFields()));
  await assertFails(setDoc(header(db), headerFields()));
  await assertSucceeds(getDoc(further(db)));
  await assertSucceeds(updateDoc(further(db), nextWrapper(2)));
  await assertSucceeds(setDoc(header(db), { ...headerFields(), vaultId: 'f'.repeat(32) }));
  await assertFails(setDoc(further(db, first), furtherFields(first)));
  await assertSucceeds(setDoc(further(db, 'e'.repeat(32)), furtherFields('e'.repeat(32))));
});

test('a broken first vault is never repaired into a copy of a further one', async () => {
  const db = await twoVaults();
  const damage = () => unchecked(raw => setDoc(header(raw), { version: 1, vaultId: 'a'.repeat(32), repairing: true }));
  await damage();
  await assertFails(setDoc(header(db), furtherFields()));
  await assertSucceeds(setDoc(header(db), { ...headerFields(), vaultId: 'c'.repeat(32) }));

  // A request may evaluate 1,000 expressions. The largest repair, for an account with a legacy approval, comes closest.
  const complete = {
    ...headerFields(), recovery: recoveryFields(), nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(512) },
  };
  const asText = { salt: bytes(16).toBase64(), nonce: bytes(24).toBase64(), ciphertext: bytes(47).toBase64() };
  for (const broken of [{ salt: bytes(15) }, asText]) { // An old header saved as text, broken in the last field, costs the most.
    await unchecked(raw => setDoc(header(raw), { ...complete, ...broken }));
    await assertSucceeds(updateDoc(header(db), { repairing: true }));
    await assertSucceeds(setDoc(header(db), { ...complete, vaultId: 'c'.repeat(32) }));
  }

  await damage();
  await unchecked(raw => updateDoc(header(raw), { vaultId: deleteField() }));
  await assertFails(setDoc(further(db, 'e'.repeat(32)), furtherFields('e'.repeat(32)))); // Its identity is not known.
  const other = as('alice');
  for (let round = 0; round < 5; round += 1) {
    const id = `e${round}`.padEnd(32, '0');
    await damage();
    await Promise.allSettled([setDoc(header(db), { ...headerFields(), vaultId: id }), setDoc(further(other, id), furtherFields(id))]);
    const { vaultId } = (await getDoc(header(db))).data();
    assert.equal(vaultId === id && await exists(further(db, id)), false);
  }
});

test('the only vault of an account lives as before, also beside a further one', async () => {
  for (const beside of [false, true]) {
    await environment.clearFirestore();
    await unchecked(raw => setDoc(doc(raw, 'approvedUsers', 'alice'), { active: true }));
    const db = as('alice');
    const paths = [further(db).path, furtherRecord(db).path];
    if (beside) await twoVaults();
    else await assertSucceeds(setDoc(header(db), headerFields()));
    const untouched = await everything(paths);
    assert.equal(Boolean(untouched[paths[0]]), beside);

    await assertSucceeds(setDoc(record(db), recordFields()));
    await assertSucceeds(updateDoc(record(db), nextRevision()));
    assert.equal((await assertSucceeds(getDocs(newest(db)))).docs[0].data().revision, 2);
    await assertSucceeds(updateDoc(header(db), { nameEnvelope: { revision: 1, nonce: bytes(24), ciphertext: bytes(40) } }));
    await assertSucceeds(updateDoc(header(db), { ...nextWrapper(2), recovery: recoveryFields() }));
    await assertSucceeds(updateDoc(header(db), { ...nextWrapper(3), recovery: recoveryFields(2) }));
    await assertSucceeds(getDoc(header(db)));
    assert.equal((await assertSucceeds(getDocs(records(db)))).size, 1);

    await assertSucceeds(updateDoc(header(db), { deleting: true }));
    await assertSucceeds(deleteDoc(record(db)));
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', 'alice', 'deletedVaults', 'a'.repeat(32)), { deletedAt: serverTimestamp() });
    batch.delete(header(db));
    await assertSucceeds(batch.commit());
    assert.equal((await assertSucceeds(getDoc(header(db)))).exists(), false);
    await assertFails(setDoc(header(db), headerFields()));
    await assertSucceeds(setDoc(header(db), { ...headerFields(), vaultId: 'f'.repeat(32) })); // Linked again with a new identity.
    await assertSucceeds(setDoc(record(db), recordFields()));
    assert.deepEqual(await everything(paths), untouched);
  }
});

test('large uploads in one batch stay within the lookup limits, for every kind of account', async () => {
  // Firestore allows 10 different lookups for one write and 20 for a batch. First see that the emulator refuses more.
  const strict = await initializeTestEnvironment({
    projectId: 'demo-lookup-limit',
    firestore: { rules: `rules_version = '2'; service cloud.firestore { match /databases/{database}/documents {
      match /own/{id} { allow create: if !exists(/databases/$(database)/documents/none/$(id)); }
    } }` },
  });
  try {
    const db = strict.unauthenticatedContext().firestore();
    const send = count => {
      const batch = writeBatch(db);
      for (let index = 0; index < count; index += 1) batch.set(doc(db, 'own', `${count}-${index}`), { value: 1 });
      return batch.commit();
    };
    await assertSucceeds(send(19));
    await assertFails(send(21));
  } finally {
    await strict.cleanup();
  }

  const accounts = {
    alice: as('alice'), // A legacy approval needs the most lookups.
    invited: as('invited'),
    customer: environment.authenticatedContext('customer', {
      email: 'customer@example.test', email_verified: true, firebase: { sign_in_provider: 'password' },
    }).firestore(),
    admin: environment.authenticatedContext('admin', googleClaims('owner@example.test')).firestore(),
  };
  await unchecked(async db => {
    for (const name of ['invited', 'customer']) await setDoc(doc(db, 'invitations', `${name}@example.test`), { active: true });
  });
  const entries = Array.from({ length: 498 }, (_, index) => index.toString(16).padStart(32, '0'));
  for (const [uid, db] of Object.entries(accounts)) {
    // Both vaults at once, then all records of each, new and changed. Today's apps write one record at a time.
    const start = writeBatch(db);
    start.set(header(db, uid), headerFields());
    start.set(further(db, FURTHER, uid), furtherFields());
    for (const id of entries) start.set(doc(collection(further(db, FURTHER, uid), 'records'), id), recordFields());
    await assertSucceeds(start.commit());
    for (const [place, fields] of [[header(db, uid), recordFields], [further(db, FURTHER, uid), nextRevision]]) {
      const batch = writeBatch(db);
      for (const id of entries) batch.set(doc(collection(place, 'records'), id), fields(), { merge: true });
      await assertSucceeds(batch.commit());
    }
    // The apps delete 8 records at a time, and the vault with its note in the end.
    await assertSucceeds(updateDoc(further(db, FURTHER, uid), { deleting: true }));
    const some = writeBatch(db);
    for (const id of entries.slice(0, 8)) some.delete(doc(collection(further(db, FURTHER, uid), 'records'), id));
    await assertSucceeds(some.commit());
    const last = writeBatch(db);
    last.set(doc(db, 'users', uid, 'deletedVaults', FURTHER), { deletedAt: serverTimestamp() });
    last.delete(further(db, FURTHER, uid));
    await assertSucceeds(last.commit());
  }
});

test('the uploads of the Android app keep working beside a further vault, and would work in one', async () => {
  const { header: saved, ...requests } = JSON.parse(await readFile(new URL('fixtures/background-sync.json', import.meta.url), 'utf8'));
  const db = as('alice');
  const decode = text => Bytes.fromBase64String(text.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
  const { vaultId, salt, nonce, ciphertext } = saved;
  const fields = { version: 1, vaultId, salt: decode(salt), nonce: decode(nonce), ciphertext: decode(ciphertext) };
  const encode = part => Buffer.from(JSON.stringify(part)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const tokenOf = uid => `${encode({ alg: 'none' })}.${encode({ iss: 'https://securetoken.google.com/demo-password-vault',
    aud: 'demo-password-vault', sub: uid, user_id: uid, iat: now, exp: now + 3600, ...googleClaims(`${uid}@example.test`) })}.`;
  const { host, port } = environment.emulators.firestore;

  for (const [place, beside, besideId] of [['vault/header', `vaults/${FURTHER}`, FURTHER], [`vaults/${vaultId}`, 'vault/header', FURTHER]]) {
    await unchecked(async raw => {
      await setDoc(doc(raw, `users/alice/${beside}`), { ...fields, vaultId: besideId, createdAt: serverTimestamp() });
      await setDoc(doc(raw, `users/alice/${place}`), { ...fields, createdAt: serverTimestamp() });
    });
    let times;
    const send = async (name, uid = 'alice') => {
      const { method, body } = requests[name];
      const text = JSON.stringify(body).replaceAll('projects/hirz-bd58e/', 'projects/demo-password-vault/').replaceAll('/vault/header', `/${place}`)
        .replaceAll('"HEADER_TIME"', () => JSON.stringify(times.header)).replaceAll('"RECORD_TIME"', () => JSON.stringify(times.record));
      const response = await fetch(`http://${host}:${port}/v1/projects/demo-password-vault/databases/(default)/documents:${method}`,
        { method: 'POST', headers: { Authorization: `Bearer ${tokenOf(uid)}` }, body: text });
      const answer = await response.json();
      if (method === 'batchGet' && response.ok) {
        const time = name => answer.find(row => row.found?.name.endsWith(name))?.found.updateTime;
        times = { header: time(`/${place}`), record: time(requests['create read'].body.documents[1].split('/').at(-1)) };
      }
      return response.status;
    };
    assert.equal(await send('create read', 'bob'), 403);
    for (const name of ['create read', 'create end', 'update read', 'update end']) assert.equal(await send(name), 200, `${name} in ${place}`);
    assert.equal((await getDocs(collection(doc(db, `users/alice/${place}`), 'records'))).size, 1);
    assert.equal((await getDocs(collection(doc(db, `users/alice/${beside}`), 'records'))).size, 0);
    // The phone takes this answer for a vault that is gone.
    await unchecked(raw => deleteDoc(doc(raw, `users/alice/${place}`)));
    assert.equal(await send('create read'), 403);
    await environment.clearFirestore();
    await unchecked(raw => setDoc(doc(raw, 'approvedUsers', 'alice'), { active: true }));
  }
});
