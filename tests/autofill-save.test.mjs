import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { mergeAutofillChange } from '../web/src/autofill-save.js';

// LoginSaveTest.kt checks the same cases for the logins that Android saves while the app is closed.
const { now, cases } = JSON.parse(await readFile(new URL('./fixtures/autofill-saves.json', import.meta.url), 'utf8'));

for (const { name, change, previous, saved } of cases) {
  test(name, () => {
    const before = structuredClone(previous);
    assert.deepEqual(JSON.parse(JSON.stringify(mergeAutofillChange(change, previous, now))), saved);
    assert.deepEqual(previous, before);
  });
}

test('the app also notes who changed the password, and takes over a whole passkey', () => {
  const { change, previous } = cases.find(({ name }) => name === 'another password');
  const saved = mergeAutofillChange(change, previous, now, 'owner@example.test');
  assert.deepEqual([saved.lastUpdatedByEmail, saved.passwordHistory[0].updatedByEmail], ['owner@example.test', 'owner@example.test']);
  const account = { type: 'password', title: 'Example', siteKey: { rp: 'example.com', id: 'x' } };
  assert.deepEqual(mergeAutofillChange({ recordId: 'r', account }, undefined, now), { ...account, modifiedAt: now });
});
