// The accounts saved on this device. Each has its own sign-in session, settings and vaults.
//
// The list holds an id, an email, whether the account is logged out and whether deleting it has begun, and never
// a secret. An account is `fresh` until a vault of its own was created or opened here. Until then no list shows it,
// and nothing of it stays when the sign-in is given up. `refused` is the last clear answer of the server. One account
// uses the storage names from before the app could hold several, so an update moves no data and signs
// nobody out. Every other account adds its own id to those names.

const LIST = 'hirz.accounts';
// Saved per vault, under the id of the vault. Removing a vault removes them.
const VAULT_KEYS = ['hirz.last-used.', 'hirz.generator-history.', 'hirz.attempts.'];
const OWN = 'hirz.@';

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(LIST));
    const accounts = saved.accounts.filter(item => typeof item?.uid === 'string' && item.uid && typeof item.email === 'string');
    return { active: accounts.some(item => item.uid === saved.active) ? saved.active : '', accounts };
  } catch {
    return { active: '', accounts: [] };
  }
}

function change(update) {
  const list = read();
  const result = update(list);
  localStorage.setItem(LIST, JSON.stringify(list));
  return result;
}

const find = (list, uid) => list.accounts.find(item => item.uid === uid);
const scopeOf = item => !item || item.first ? '' : item.uid;
/** The name under which a setting of the account with this scope is saved. */
export const nameIn = (scope, name) => scope ? `${OWN}${scope}.${name}` : name === 'theme' ? 'hirz-theme' : `hirz.${name}`;

// A page keeps the account it was opened with. Another account always means a new page, so no vault, key or
// setting of the previous one can stay in memory. Firebase reads the saved sessions of all accounts.
const opened = read();
const here = { uid: opened.active, scope: scopeOf(find(opened, opened.active)) };

/**
 * One tab at a time adds, logs out or removes an account. Otherwise two tabs could give two accounts the same
 * names, or the list and the saved sessions could stop matching.
 */
export const withAccountsLock = work => navigator.locks ? navigator.locks.request(LIST, work) : work();

/** The accounts that count as saved on this device, for every list on screen. */
export const savedAccounts = () => read().accounts.filter(item => !item.fresh);
/** Whether an account has a session here, also one that has no vault yet. */
export const isAnySignedIn = () => read().accounts.some(item => !item.out);
export const savedAccount = uid => find(read(), uid);
export const currentAccount = () => savedAccount(here.uid);
export const currentScope = () => here.scope;
/** The name under which a setting of this page's account is saved. */
export const settingName = name => nameIn(here.scope, name);
export const accountScope = uid => scopeOf(savedAccount(uid));

/** Whether other accounts are saved while the current one is logged out or gone, so the user has to choose. */
export function mustChooseAccount() {
  const { accounts } = read();
  const current = accounts.find(item => item.uid === here.uid);
  return (!current || Boolean(current.out)) && accounts.some(item => item.uid !== here.uid && !item.fresh);
}

/** The account that the next page opens. Another tab may have changed it. */
export function activeAccount() {
  const list = read();
  return find(list, list.active);
}

/** Whether there is a list. Right after an update there is none yet, and also when it cannot be read. */
export function hasAccountList() {
  try {
    return Array.isArray(JSON.parse(localStorage.getItem(LIST)).accounts);
  } catch {
    return false;
  }
}

/**
 * Whether a session saved under this scope belongs to an account in the list, or to the one of before an update.
 * An older version of the app knows only the first names, so somebody may have signed in there without the list.
 */
export function expectsSession(scope) {
  const { accounts } = read();
  if (!scope) return !hasAccountList() || accounts.some(item => item.first);
  return accounts.some(item => scopeOf(item) === scope && !item.out);
}

/** Whether another page made a different account the current one. */
export function isOtherAccountActive() {
  const list = read();
  if (list.active === here.uid) return false;
  return Boolean(here.uid) || scopeOf(find(list, list.active)) !== here.scope;
}

/** Notes who is signed in on this page, for example at the first start after an update. */
export function rememberAccount({ uid, email }) {
  if (!uid || !email || (here.scope && here.scope !== uid)) return;
  const known = savedAccount(uid);
  if (here.uid === uid && known?.email === email && !known.out) return;
  if (here.uid === uid && !known && hasAccountList()) return; // Another tab has just given it up or removed it.
  try { change(list => {
    if (!here.scope) {
      // An older version of the app may have signed in somebody else under the first names.
      for (const item of list.accounts) if (item.first && item.uid !== uid) Object.assign(item, { first: undefined, out: true });
    }
    const item = find(list, uid);
    if (item) Object.assign(item, { email, out: undefined, first: here.scope ? undefined : true });
    else list.accounts.push({ uid, email, fresh: true, ...(!here.scope && { first: true }) });
    list.active = uid;
  }); } catch { return; } // The app still works. The next start tries again.
  here.uid = uid;
}

/** The scope an account has, or would get if it were added now. */
export function scopeForSignIn(uid) {
  const { accounts } = read();
  const known = accounts.find(item => item.uid === uid);
  return known ? scopeOf(known) : accounts.some(item => item.first) ? uid : '';
}

/**
 * Makes an approved account that has just signed in, or was chosen, the one that the next page opens. A sign-in
 * that never got a vault is given up with this. The next start ends its session, like every one without an account.
 */
export function activateAccount({ uid, email }) {
  const scope = scopeForSignIn(uid);
  const { added, left } = change(list => {
    const item = find(list, uid);
    if (item) Object.assign(item, { email: email || item.email, out: undefined, deleting: undefined, refused: undefined });
    else list.accounts.push({ uid, email, fresh: true, ...(!scope && { first: true }) });
    list.active = uid;
    const given = list.accounts.filter(other => other.fresh && other.uid !== uid);
    list.accounts = list.accounts.filter(other => !given.includes(other));
    return { added: !item, left: given };
  });
  // A new account starts in the look and language on screen. Later changes stay its own.
  if (added && scope) try {
    for (const name of ['theme', 'language']) {
      const value = localStorage.getItem(settingName(name));
      if (value !== null) localStorage.setItem(nameIn(scope, name), value);
    }
  } catch { /* It then starts with the usual ones. */ }
  for (const item of left) forgetSettings(item);
}

/** A vault of this account was created or opened here, so the account is saved on this device from now on. */
export function keepAccount(uid) {
  if (savedAccount(uid)?.fresh) change(list => { find(list, uid).fresh = undefined; });
}

/** Notes that the server has just approved an account, so its vault can open here before the next answer. */
export function noteApproval(uid, projectId) {
  localStorage.setItem(nameIn(scopeOf(savedAccount(uid)), `approval.${projectId}`), uid);
}

/** A message for the next page of this tab. It is read once. */
export function leaveNote(name, value) {
  try { sessionStorage.setItem(name, value); } catch { /* The next page then goes on without it. */ }
}
export function takeNote(name) {
  try {
    const value = sessionStorage.getItem(name);
    sessionStorage.removeItem(name);
    return value;
  } catch {
    return null;
  }
}

/** Notes that the server clearly refused a saved account. Its next approved sign-in takes the note away. */
export function noteRefusal(uid) {
  if (savedAccount(uid)) change(list => { find(list, uid).refused = true; });
}

/**
 * Notes that deleting an account has begun, and which of its vaults the user chose to delete from this device.
 * `gone` means that the server confirmed it. Without a note there is nothing to finish.
 */
export function noteDeletion(uid, note) {
  change(list => {
    const item = find(list, uid);
    if (!item) throw new Error('This account is not in the list');
    item.deleting = note;
  });
}

export function markLoggedOut(uid) {
  const known = savedAccount(uid);
  if (!known) return;
  if (known.fresh) return forgetAccount(uid); // It was never saved.
  change(list => { find(list, uid).out = true; });
  // Without a session, the note that this account was approved must not open anything offline.
  const approval = nameIn(scopeOf(known), 'approval.');
  for (const key of Object.keys(localStorage)) if (key.startsWith(approval)) localStorage.removeItem(key);
}

/** Forgets an account and its settings on this device. */
export function forgetAccount(uid) {
  const known = savedAccount(uid);
  if (!known) return;
  forgetSettings(known);
  change(list => {
    list.accounts = list.accounts.filter(item => item.uid !== uid);
    if (list.active === uid) list.active = '';
  });
}

function forgetSettings(account) {
  const scope = scopeOf(account);
  const own = scope
    ? key => key.startsWith(nameIn(scope, ''))
    : key => key === 'hirz-theme' || (key.startsWith('hirz.') && key !== LIST && !key.startsWith(OWN)
      && !VAULT_KEYS.some(prefix => key.startsWith(prefix)));
  for (const key of Object.keys(localStorage)) if (own(key)) localStorage.removeItem(key);
}

/** Calls back when another tab adds, switches, logs out or removes an account. */
export function onAccountsChanged(callback) {
  window.addEventListener('storage', event => {
    if (event.key === LIST || event.key === null) callback();
  });
}
