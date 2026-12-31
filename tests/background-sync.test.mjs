import assert from 'node:assert/strict';
import test from 'node:test';

const ahmed = { uid: 'ahmed-id', refreshToken: 'token' };
const calls = [];
let fails = false;
// Capacitor looks for the bridge of the app when it loads, so this file needs a process of its own.
globalThis.androidBridge = {};
globalThis.Capacitor = {
  PluginHeaders: [{ name: 'HirzSync', methods: ['keep', 'forget'].map(name => ({ name, rtype: 'promise' })) }],
  nativePromise: async (_plugin, name, options) => { calls.push([name, options.uid]); if (fails) throw new Error('not now'); },
};
const { keepBackgroundSync, endBackgroundSync } = await import('../web/src/sync/background.js');

test('an account that logged out is never handed over for uploads in the background again', async () => {
  await keepBackgroundSync('project', ahmed);
  await keepBackgroundSync('project', ahmed);
  assert.deepEqual(calls.splice(0), [['keep', ahmed.uid]]);
  // The phone still has it, so the account stays signed in and can go on.
  fails = true;
  await assert.rejects(endBackgroundSync(ahmed.uid));
  fails = false;
  await keepBackgroundSync('project', ahmed);
  assert.deepEqual(calls.splice(0), [['forget', ahmed.uid], ['keep', ahmed.uid]]);
  // An answer of the server that was on its way arrives after the log out.
  await endBackgroundSync(ahmed.uid);
  await keepBackgroundSync('project', ahmed);
  await keepBackgroundSync('project', { ...ahmed, refreshToken: 'newer' });
  assert.deepEqual(calls.splice(0), [['forget', ahmed.uid]]);
  await keepBackgroundSync('project', { uid: 'sami-id', refreshToken: 'token' });
  assert.deepEqual(calls, [['keep', 'sami-id']]);
});
