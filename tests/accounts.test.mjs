import assert from 'node:assert/strict';
import test from 'node:test';

let saved;
globalThis.window = new EventTarget();
globalThis.localStorage = new Proxy({}, {
  get: (_target, name) => ({
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => { saved.set(key, String(value)); },
    removeItem: key => { saved.delete(key); },
  })[name] ?? saved.get(name),
  ownKeys: () => [...saved.keys()],
  getOwnPropertyDescriptor: (_target, name) => saved.has(name) ? { enumerable: true, configurable: true, value: saved.get(name) } : undefined,
});

let pages = 0;
/** Opens the app: every page reads the list once and keeps the account it was opened with. */
const open = () => import(`../web/src/accounts.js?page=${++pages}`);
const start = (entries = {}) => { saved = new Map(Object.entries(entries)); return open(); };
const ahmed = { uid: 'ahmed-id', email: 'ahmed@example.test' };
const sami = { uid: 'sami-id', email: 'sami@example.test' };

test('an update keeps the names of the only account', async () => {
  const page = await start({ 'hirz.autolock': '15', 'hirz-theme': 'dark' });
  assert.equal(page.currentAccount(), undefined);
  assert.equal(page.mustChooseAccount(), false);
  page.rememberAccount(ahmed);
  assert.deepEqual(page.savedAccounts(), [{ ...ahmed, first: true }]);
  assert.equal(page.settingName('autolock'), 'hirz.autolock');
  assert.equal(page.settingName('theme'), 'hirz-theme');
  assert.equal(page.accountScope(ahmed.uid), '');
  assert.equal(page.ownsOldVaults(), true);
});

test('a second account has its own names and never gets old vaults', async () => {
  let page = await start({ 'hirz.autolock': '15', 'hirz-theme': 'dark', 'hirz.language': 'ar' });
  page.rememberAccount(ahmed);
  assert.equal(page.scopeForSignIn(sami.uid), sami.uid);
  page.activateAccount(sami);
  assert.equal(page.settingName('autolock'), 'hirz.autolock', 'an open page keeps its account');
  assert.equal(page.isOtherAccountActive(), true);
  page = await open();
  assert.equal(page.currentAccount().email, sami.email);
  assert.equal(page.settingName('autolock'), 'hirz.@sami-id.autolock');
  assert.equal(saved.get(page.settingName('theme')), 'dark');
  assert.equal(saved.get(page.settingName('language')), 'ar');
  assert.equal(saved.get(page.settingName('autolock')), undefined);
  assert.equal(page.ownsOldVaults(), false);
  page.forgetAccount(ahmed.uid);
  assert.equal(page.ownsOldVaults(), false);
  assert.equal(page.scopeForSignIn('lina-id'), '', 'the free names go to the next account');
});

test('logging out and removing touch one account', async () => {
  let page = await start({ 'hirz.last-used.vault-a': '{}', 'hirz.generator-history.vault-b': '[]', 'hirz.autolock': '15' });
  page.rememberAccount(ahmed);
  page.activateAccount(sami);
  page = await open();
  saved.set(page.settingName('autolock'), '30');
  saved.set('hirz.approval.project', ahmed.uid);
  saved.set(page.settingName('approval.project'), sami.uid);
  page.markLoggedOut(ahmed.uid);
  assert.equal(page.savedAccount(ahmed.uid).out, true);
  assert.equal(saved.has('hirz.approval.project'), false);
  assert.equal(saved.get('hirz.@sami-id.approval.project'), sami.uid);
  assert.equal(page.currentAccount().out, undefined);
  assert.equal(page.mustChooseAccount(), false);
  page.forgetAccount(ahmed.uid);
  assert.equal(saved.has('hirz.autolock'), false);
  assert.equal(saved.get('hirz.@sami-id.autolock'), '30');
  assert.ok(saved.has('hirz.last-used.vault-a') && saved.has('hirz.generator-history.vault-b'), 'these go with their vault');
  assert.deepEqual(page.savedAccounts().map(item => item.uid), [sami.uid]);
  page.markLoggedOut(sami.uid);
  assert.equal(page.mustChooseAccount(), false, 'nobody else to choose');
});

test('after the current account logs out, the user chooses', async () => {
  let page = await start();
  page.rememberAccount(ahmed);
  page.activateAccount(sami);
  page = await open();
  page.markLoggedOut(sami.uid);
  assert.equal(page.mustChooseAccount(), true);
  page.activateAccount(ahmed);
  page = await open();
  assert.equal(page.mustChooseAccount(), false);
  assert.equal(page.currentScope(), '');
  // The sign-in of another page never moves this one to another account.
  page.rememberAccount(ahmed);
  assert.equal(page.isOtherAccountActive(), false);
});

test('somebody else under the first names pushes the first account out, logged out', async () => {
  const page = await start();
  page.rememberAccount(ahmed);
  page.rememberAccount(sami);
  assert.deepEqual(page.savedAccounts(), [{ ...ahmed, out: true }, { ...sami, first: true }]);
  assert.equal(page.accountScope(ahmed.uid), ahmed.uid);
});

test('a broken list starts empty and holds no secret', async () => {
  for (const list of ['', '{', 'null', '{"accounts":[null,{"uid":1},{"uid":"x"}]}']) {
    const page = await start({ 'hirz.accounts': list });
    assert.deepEqual(page.savedAccounts(), []);
    page.rememberAccount({ ...ahmed, refreshToken: 'secret' });
    assert.equal(saved.get('hirz.accounts').includes('secret'), false);
  }
});
