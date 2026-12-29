// The native Android core and the browser WASM must read each other's vaults byte for byte.
// The two ciphertexts of one text always differ, because every seal takes a new random nonce.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Bytes } from 'firebase/firestore';
import init, { VaultSession } from '../web/wasm/vault.js';

await init({ module_or_path: await readFile(new URL('../web/wasm/vault_bg.wasm', import.meta.url)) });
const encode = text => new TextEncoder().encode(text);
const load = async path => JSON.parse(await readFile(path, 'utf8'));

/** The same conversion as in web/src/sync/firebase.js: base64url text here, bytes on the server. */
function throughFirestore(text) {
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const stored = Bytes.fromBase64String(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return { size: stored.toUint8Array().length,
    text: stored.toBase64().replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') };
}

function checkVault({ password, header, deviceSecret, deviceEnvelope, records, refused }) {
  const sessions = [VaultSession.unlock(encode(password), header)];
  if (deviceSecret) {
    sessions.push(VaultSession.unlockWithPasskey(new Uint8Array(Buffer.from(deviceSecret, 'base64url')), header, deviceEnvelope));
  }
  assert.ok(records.length > 0);
  for (const vault of sessions) {
    assert.equal(vault.headerJson(), header);
    for (const { name, id, envelope, text, bytes } of records) {
      const opened = vault.openRecord(id, envelope);
      if (text === null) assert.equal(opened, undefined, name);
      else assert.deepEqual(Buffer.from(opened), bytes ? Buffer.from(bytes, 'base64url') : Buffer.from(text), name);

      const parts = JSON.parse(envelope);
      assert.deepEqual(Object.keys(parts), ['version', 'revision', 'nonce', 'ciphertext'], name);
      assert.equal(JSON.stringify(parts), envelope, name);
      const [nonce, ciphertext] = [throughFirestore(parts.nonce), throughFirestore(parts.ciphertext)];
      assert.deepEqual([nonce.text, ciphertext.text, nonce.size], [parts.nonce, parts.ciphertext, 24], name);
      assert.ok(ciphertext.size >= 17 && ciphertext.size <= 32785, name);
    }
    for (const { name, id, envelope } of refused) assert.throws(() => vault.openRecord(id, envelope), undefined, name);
    vault.free();
  }
}

const fixture = await load(new URL('./fixtures/native-core-web.json', import.meta.url));

test('the browser WASM still opens the vaults that the native core is tested with', () => {
  assert.equal(fixture.length, 2);
  assert.ok(fixture[0].refused.length > 0);
  fixture.forEach(checkVault);
});

// VaultCoreTest.kt seals every text of the fixture again on Android and leaves the result for this test.
const sealedOnAndroid = process.env.HIRZ_NATIVE_RECORDS;
test('the browser WASM opens every record that Android sealed', { skip: !sealedOnAndroid && 'needs the result of VaultCoreTest' }, async () => {
  const vaults = await load(sealedOnAndroid);
  assert.deepEqual(vaults.map(vault => vault.name), fixture.map(vault => vault.name));
  vaults.forEach((vault, at) => {
    const { header, records } = fixture[at];
    assert.equal(vault.header, header);
    const identity = ({ name, id, envelope, text, bytes }) => ({ name, id, revision: JSON.parse(envelope).revision, text, bytes });
    assert.deepEqual(vault.records.map(identity), records.map(identity));
    assert.ok(vault.refused.length > 0, 'Android also gives an envelope that it changed');
    for (const [row, record] of vault.records.entries()) assert.notEqual(record.envelope, records[row].envelope);
    checkVault(vault);
  });
});
