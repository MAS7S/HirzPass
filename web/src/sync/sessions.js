// The sign-in sessions that Firebase saves on this device, one per app name. Firebase itself gives up on slow
// storage after a few seconds and then goes on without it, so it can report a sign-out that never reached the
// storage. These functions wait, and look at the names only. `savedSession` alone reads a session.

const DATABASE = 'firebaseLocalStorageDb';
const STORE = 'firebaseLocalStorage';
const PATIENCE = 30_000;

const prefix = apiKey => `firebase:authUser:${apiKey}:`;
/** The account that was here first uses the unnamed Firebase app. */
export const sessionKey = (apiKey, scope) => `${prefix(apiKey)}${scope || '[DEFAULT]'}`;

/** Runs one transaction. The answer is undefined when Firebase never saved anything, and it fails when unsure. */
function transact(mode, work, patience) {
  let timer;
  return new Promise((resolve, reject) => {
    let late = false;
    timer = setTimeout(() => { late = true; reject(new Error('Storage is too slow')); }, patience);
    const opening = indexedDB.open(DATABASE);
    let missing = false;
    opening.onupgradeneeded = () => {
      missing = true;
      opening.transaction.abort(); // Nothing was saved. Do not create the database.
    };
    opening.onerror = () => missing ? resolve(undefined) : reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      if (late || !database.objectStoreNames.contains(STORE)) {
        database.close();
        return resolve(undefined);
      }
      try {
        const transaction = database.transaction(STORE, mode);
        const request = work(transaction.objectStore(STORE));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
      } catch (error) {
        reject(error);
      } finally {
        database.close(); // It closes after the transaction.
      }
    };
  }).finally(() => clearTimeout(timer));
}

/** Whether a session is saved, or undefined when the storage does not tell. */
export async function hasSession(key, patience = 10_000) {
  try {
    if (localStorage.getItem(key) !== null) return true;
    return await transact('readonly', store => store.getKey(key), patience) !== undefined;
  } catch {
    return undefined;
  }
}

/** The session of one account, only to ask the server whether that account still exists. */
export async function savedSession(apiKey, scope, uid) {
  const key = sessionKey(apiKey, scope);
  const saved = localStorage.getItem(key);
  const user = saved ? JSON.parse(saved) : (await transact('readonly', store => store.get(key), 10_000))?.value;
  return user?.uid === uid ? { uid, ...user.stsTokenManager } : undefined;
}

/**
 * Whether the account of a session still exists, or undefined when the server does not tell. Firebase gives the
 * same error for a deleted account and for a changed password, so this looks at the answer of the server itself.
 */
export async function accountExists(apiKey, emulators, { uid, accessToken, refreshToken }) {
  const ask = async (address, body) => {
    const response = await fetch(`${emulators ? 'http://127.0.0.1:9099/' : 'https://'}${address}?key=${encodeURIComponent(apiKey)}`,
      { method: 'POST', body, signal: AbortSignal.timeout(8000),
        ...(typeof body === 'string' && { headers: { 'Content-Type': 'application/json' } }) });
    const answer = await response.json();
    const error = String(answer.error?.message ?? '').split(' ')[0];
    if (error === 'USER_NOT_FOUND') return false;
    return error === 'USER_DISABLED' || answer.user_id === uid || answer.users?.[0]?.localId === uid || undefined;
  };
  try {
    return await ask('identitytoolkit.googleapis.com/v1/accounts:lookup', JSON.stringify({ idToken: accessToken }))
      // The first token lasts an hour. The other one still tells after that.
      ?? await ask('securetoken.googleapis.com/v1/token', new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }));
  } catch {
    return undefined;
  }
}

/** Deletes one session, and returns true only when it is really gone. */
export async function endSession(apiKey, scope) {
  const key = sessionKey(apiKey, scope);
  try {
    // Firebase falls back to this storage when the other one is slow.
    localStorage.removeItem(key);
    const left = await transact('readwrite', store => {
      store.delete(key);
      return store.getKey(key);
    }, PATIENCE);
    if (left !== undefined || localStorage.getItem(key) !== null) return false;
  } catch {
    return false;
  }
  // Firebase in this page and in other tabs then looks again and signs out as well.
  try {
    const channel = new BroadcastChannel('firebase:auth:idb');
    channel.postMessage({ key });
    channel.close();
  } catch { /* They notice at their next start. */ }
  return true;
}

/** The scopes of all saved sessions. */
export async function savedScopes(apiKey) {
  const start = prefix(apiKey);
  const keys = [...Object.keys(localStorage), ...await transact('readonly', store => store.getAllKeys(), PATIENCE) ?? []];
  const names = keys.filter(key => key.startsWith(start)).map(key => key.slice(start.length));
  return [...new Set(names)].map(name => name === '[DEFAULT]' ? '' : name);
}
