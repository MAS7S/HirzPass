import assert from 'node:assert/strict';
import test from 'node:test';

const saved = new Map();
globalThis.window = new EventTarget();
globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { saved.set(key, String(value)); } };
saved.set('hirz.accounts', JSON.stringify({ active: 'first', accounts: [
  { uid: 'first', email: 'first@example.test', first: true }, { uid: 'second', email: 'second@example.test' }] }));
saved.set('hirz.autolock', '15');
saved.set('hirz.@second.autolock', '30');
saved.set('hirz.@second.siteIcons', 'false');
const { DEFAULTS, earlierSettings, settingOf } = await import('../web/src/vault-settings.js');

test('a new vault starts with every optional switch off and every protection on', () => {
  for (const name of ['lockOnHide', 'siteIcons', 'hideIdentifiers', 'browserAutofill.chrome', 'browserAutofill.brave']) {
    assert.equal(settingOf({}, name), 'false', name);
  }
  assert.equal(settingOf({}, 'authenticator'), 'true', 'a password can have a two-factor code');
  assert.equal(settingOf({ authenticator: 'false' }, 'authenticator'), 'false', 'turned off by the user');
  assert.equal(settingOf({}, 'autolock'), '5');
  assert.equal(settingOf({}, 'clipboardDelay'), '15');
  assert.equal(settingOf({}, 'totpVerification'), 'true');
  assert.equal(settingOf({}, 'screenshots'), 'false', 'pictures of the screen stay blocked');
  assert.equal(settingOf(undefined, 'screenshots'), 'false', 'also without an open vault');
});

test('a vault from before keeps what its own account used', () => {
  const first = earlierSettings('first');
  const second = earlierSettings('second');
  assert.deepEqual([first.autolock, first.siteIcons, first.lockOnHide, first.authenticator], ['15', 'true', 'true', 'true']);
  assert.deepEqual([second.autolock, second.siteIcons, second.lockOnHide], ['30', 'false', 'true']);
  assert.equal(first.earlier, true);
  assert.equal(earlierSettings('').autolock, '15', 'without an owner: the account that is open');
  assert.deepEqual(Object.keys(first).sort(), [...Object.keys(DEFAULTS), 'earlier'].sort());
});
