import assert from 'node:assert/strict';
import test from 'node:test';
import { firstPlace, furtherPlace, samePlace, vaultPlace } from '../web/src/sync/place.js';
import { synchronize, uploadWaiting } from '../web/src/sync/replica.js';

const ID = 'a'.repeat(32), user = { uid: 'person' };
const header = { version: 1, vaultId: ID, salt: 's', nonce: 'n', ciphertext: 'c' };
const envelope = (revision, nonce = `n${revision}`) => ({ version: 1, revision, nonce, ciphertext: 'c' });
const change = (id, revision) => ({ id, envelope: envelope(revision), parent: revision > 1 ? envelope(revision - 1) : null });

/** One saved vault and a cloud that notes every request with its place. */
function setup(patch = {}, waiting = []) {
  const profile = { id: 'here', header, cloud: 'project:person', ...patch };
  const asked = [], received = [];
  return {
    asked, received, profile, user, isCurrent: () => true, syncName: async () => {},
    store: {
      pending: async () => waiting,
      receive: async (_, frames) => { received.push(...frames.map(frame => frame.id)); },
      updateProfile: async (_, next) => Object.assign(profile, next(profile)),
    },
    remote: {
      identity: ({ uid }) => `project:${uid}`,
      getVault: async place => { asked.push(['header', place.join('/')]); return { header }; },
      write: async (place, _, op) => { asked.push([op.id, place.join('/')]); return { id: op.id, envelope: op.envelope }; },
      async *pull(place, cursor) {
        asked.push(['records', place.join('/')]);
        assert.equal(cursor, undefined);
        yield [{ id: 'new', envelope: envelope(1), updatedAt: { seconds: 5, nanoseconds: 0 } }];
      },
    },
  };
}

test('a vault saved by any released version stays at the first place', () => {
  for (const item of [undefined, { header }, { header, cloud: 'project:person' }, { header, linking: 'project:person', further: undefined }]) {
    assert.deepEqual(vaultPlace('person', item), ['users', 'person', 'vault', 'header']);
  }
  assert.deepEqual(vaultPlace('person', { header, further: true }), ['users', 'person', 'vaults', ID]);
  assert.ok(samePlace(firstPlace('person'), firstPlace('person')) && samePlace(undefined, undefined));
  assert.ok(!samePlace(firstPlace('person'), furtherPlace('person', ID)) && !samePlace(firstPlace('person'), undefined));
  assert.ok(!samePlace(firstPlace('person'), firstPlace('somebody')));
});

test('a sync asks for one place only', async () => {
  for (const [patch, place] of [[{}, 'users/person/vault/header'], [{ further: true }, `users/person/vaults/${ID}`]]) {
    const vault = setup(patch, [change('one', 1)]);
    await synchronize(vault);
    assert.deepEqual(vault.asked, [['header', place], ['one', place], ['records', place]]);
    assert.deepEqual(vault.received, ['one', 'new']);
    assert.deepEqual(vault.profile.cursor, { seconds: 5, nanoseconds: 0 });
  }
});

test('the upload of a closed vault only writes, and asks nothing without a change', async () => {
  const vault = setup({ further: true }, [change('one', 1), change('two', 1)]);
  assert.equal(await uploadWaiting(vault), true);
  assert.deepEqual(vault.asked, [['one', `users/person/vaults/${ID}`], ['two', `users/person/vaults/${ID}`]]);
  assert.equal(vault.profile.cursor, undefined);
  const idle = setup();
  assert.equal(await uploadWaiting(idle), true);
  assert.deepEqual(idle.asked, []);
});

test('after a conflict the later changes of that record wait, and the others go on', async () => {
  const vault = setup({}, [change('one', 1), change('one', 2), change('two', 1)]);
  const { write } = vault.remote;
  vault.remote.write = async (...args) => ({ ...await write(...args), ...(args[2].id === 'one' && { envelope: envelope(1, 'theirs') }) });
  await uploadWaiting(vault);
  assert.deepEqual(vault.asked.map(([id]) => id), ['one', 'two']);
});

test('an upload stops when its vault opens, and never uses another account', async () => {
  const vault = setup({}, [change('one', 1), change('two', 1)]);
  let current = true;
  const { write } = vault.remote;
  vault.remote.write = async (...args) => { current = false; return write(...args); };
  assert.equal(await uploadWaiting({ ...vault, isCurrent: () => current }), false);
  assert.deepEqual(vault.asked.map(([id]) => id), ['one']);
  assert.deepEqual(vault.received, []); // The open vault sends it again and hears that the server has it.
  const other = setup({ cloud: 'project:somebody' }, [change('one', 1)]);
  await assert.rejects(uploadWaiting(other), { key: 'error.syncAccount' });
  assert.deepEqual(other.asked, []);
});
