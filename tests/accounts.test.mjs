import assert from 'node:assert/strict';
import test from 'node:test';
import { isVaultOwnedBy, vaultOwner } from '../web/src/crypto/quick-unlock.js';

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
/** Signed in, and a vault was created or opened. */
const remember = (page, account) => { page.rememberAccount(account); page.keepAccount(account.uid); };
const activate = (page, account) => { page.activateAccount(account); page.keepAccount(account.uid); };

test('an update keeps the names of the only account', async () => {
  const page = await start({ 'hirz.autolock': '15', 'hirz-theme': 'dark' });
  assert.equal(page.currentAccount(), undefined);
  assert.equal(page.mustChooseAccount(), false);
  remember(page, ahmed);
  assert.deepEqual(page.savedAccounts(), [{ ...ahmed, first: true }]);
  assert.equal(page.settingName('autolock'), 'hirz.autolock');
  assert.equal(page.settingName('theme'), 'hirz-theme');
  assert.equal(page.accountScope(ahmed.uid), '');
});

test('a second account has its own names', async () => {
  let page = await start({ 'hirz.autolock': '15', 'hirz-theme': 'dark', 'hirz.language': 'ar' });
  remember(page, ahmed);
  assert.equal(page.scopeForSignIn(sami.uid), sami.uid);
  activate(page, sami);
  assert.equal(page.settingName('autolock'), 'hirz.autolock', 'an open page keeps its account');
  assert.equal(page.isOtherAccountActive(), true);
  page = await open();
  assert.equal(page.currentAccount().email, sami.email);
  assert.equal(page.settingName('autolock'), 'hirz.@sami-id.autolock');
  assert.equal(saved.get(page.settingName('theme')), 'dark');
  assert.equal(saved.get(page.settingName('language')), 'ar');
  assert.equal(saved.get(page.settingName('autolock')), undefined);
  page.forgetAccount(ahmed.uid);
  assert.equal(page.scopeForSignIn('lina-id'), '', 'the free names go to the next account');
});

test('logging out and removing touch one account', async () => {
  let page = await start({ 'hirz.last-used.vault-a': '{}', 'hirz.generator-history.vault-b': '[]', 'hirz.autolock': '15' });
  remember(page, ahmed);
  activate(page, sami);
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
  remember(page, ahmed);
  activate(page, sami);
  page = await open();
  page.markLoggedOut(sami.uid);
  assert.equal(page.mustChooseAccount(), true);
  activate(page, ahmed);
  page = await open();
  assert.equal(page.mustChooseAccount(), false);
  assert.equal(page.currentScope(), '');
  // The sign-in of another page never moves this one to another account.
  remember(page, ahmed);
  assert.equal(page.isOtherAccountActive(), false);
});

test('somebody else under the first names pushes the first account out, logged out', async () => {
  const page = await start();
  remember(page, ahmed);
  remember(page, sami);
  assert.deepEqual(page.savedAccounts(), [{ ...ahmed, out: true }, { ...sami, first: true }]);
  assert.equal(page.accountScope(ahmed.uid), ahmed.uid);
});

test('a page sees the account that another tab made the current one', async () => {
  const page = await start();
  remember(page, ahmed);
  const other = await open();
  activate(other, sami);
  assert.equal(page.currentAccount().uid, ahmed.uid);
  assert.equal(page.activeAccount().uid, sami.uid);
});

test('only sessions of listed accounts are expected, and before the first list also the old one', async () => {
  let page = await start();
  assert.equal(page.hasAccountList(), false);
  assert.equal(page.expectsSession(''), true, 'an update signs nobody out');
  assert.equal(page.expectsSession(sami.uid), false);
  remember(page, ahmed);
  activate(page, sami);
  assert.deepEqual(['', sami.uid, 'lina-id'].map(page.expectsSession), [true, true, false]);
  page.markLoggedOut(sami.uid);
  assert.equal(page.expectsSession(sami.uid), false);
  page.forgetAccount(ahmed.uid);
  page.forgetAccount(sami.uid);
  page = await open();
  assert.equal(page.hasAccountList(), true);
  assert.equal(page.expectsSession(''), false, 'a removed account never comes back by itself');
});

test('a list that cannot be saved is reported and adds nothing', async () => {
  const page = await start();
  remember(page, ahmed);
  const { set } = saved;
  saved.set = () => { throw new Error('Full'); };
  assert.throws(() => page.activateAccount(sami));
  saved.set = set;
  assert.deepEqual(page.savedAccounts().map(item => item.uid), [ahmed.uid]);
});

test('the owner of a vault is the same everywhere, and may be unknown', () => {
  assert.equal(vaultOwner({ owner: 'a' }), 'a');
  assert.equal(vaultOwner({ cloud: 'a' }), 'a');
  assert.equal(vaultOwner({ linking: 'a' }), 'a');
  assert.equal(vaultOwner({}), '');
  assert.equal(isVaultOwnedBy({}, 'a'), false);
  assert.equal(isVaultOwnedBy({ linking: 'a' }, 'a'), true);
});

test('a broken list starts empty and holds no secret', async () => {
  for (const list of ['', '{', 'null', '{"accounts":[null,{"uid":1},{"uid":"x"}]}']) {
    const page = await start({ 'hirz.accounts': list });
    assert.deepEqual(page.savedAccounts(), []);
    page.rememberAccount({ ...ahmed, refreshToken: 'secret' });
    assert.equal(saved.get('hirz.accounts').includes('secret'), false);
  }
});

test('a note about a deletion that has begun stays until it is taken back or the account signs in again', async () => {
  const page = await start();
  remember(page, ahmed);
  page.noteDeletion(ahmed.uid, { vaults: ['one'] });
  const next = await open();
  remember(next, ahmed); // A start with the saved session proves nothing.
  assert.deepEqual(next.savedAccount(ahmed.uid).deleting, { vaults: ['one'] });
  next.noteDeletion(ahmed.uid, undefined);
  assert.equal(next.savedAccount(ahmed.uid).deleting, undefined);
  next.noteDeletion(ahmed.uid, { vaults: [] });
  activate(next, ahmed);
  assert.equal(next.savedAccount(ahmed.uid).deleting, undefined);
  assert.throws(() => next.noteDeletion(sami.uid, { vaults: [] }), 'without a note, nothing may be deleted');
});

test('an account counts as saved with its first vault, and a sign-in that is given up leaves nothing', async () => {
  let page = await start();
  page.activateAccount(ahmed);
  page = await open();
  assert.deepEqual(page.savedAccounts(), [], 'no list shows it yet');
  assert.equal(page.currentAccount().uid, ahmed.uid);
  assert.equal(page.isAnySignedIn(), true);
  page.rememberAccount(ahmed);
  assert.deepEqual(page.savedAccounts(), []);
  page.markLoggedOut(ahmed.uid);
  assert.equal(page.savedAccount(ahmed.uid), undefined);
  assert.equal(page.expectsSession(''), false);

  page = await start();
  activate(page, ahmed);
  page.activateAccount(sami);
  page = await open();
  saved.set(page.settingName('autolock'), '30');
  assert.deepEqual(page.savedAccounts().map(item => item.uid), [ahmed.uid]);
  page.activateAccount(ahmed); // Another account was chosen instead of a vault for this one.
  assert.equal(page.savedAccount(sami.uid), undefined);
  assert.equal(page.expectsSession(sami.uid), false, 'the next start ends its session');
  assert.equal([...saved.keys()].some(key => key.includes(sami.uid)), false);
  page.markLoggedOut(ahmed.uid);
  assert.equal(page.savedAccount(ahmed.uid).out, true, 'an account with a vault stays');
  assert.equal(page.isAnySignedIn(), false);
});

test('a page never brings back its account that another tab gave up', async () => {
  let page = await start();
  page.activateAccount(ahmed);
  page = await open();
  const other = await open();
  other.activateAccount(sami);
  page.rememberAccount(ahmed);
  assert.equal(page.activeAccount().uid, sami.uid);
  assert.equal(page.savedAccount(ahmed.uid), undefined);
});

test('a refusal is noted only for a saved account, until it signs in again', async () => {
  const page = await start();
  page.noteRefusal(sami.uid);
  assert.equal(page.hasAccountList(), false);
  activate(page, ahmed);
  page.noteRefusal(ahmed.uid);
  assert.equal(page.savedAccount(ahmed.uid).refused, true);
  page.activateAccount(ahmed);
  assert.equal(page.savedAccount(ahmed.uid).refused, undefined);
});
