import { registerPlugin } from '@capacitor/core';
import { VaultUiError } from '../errors.js';
import { keyOf, plain, table, tableNames } from './tables.js';

// The Android app keeps the vaults in its own database (VaultDatabase.kt), where it can use them without a page. This is
// the only file that talks to it. The rules of the storage stay in vault-store.js, for every platform.

const MESSAGE_SIZE = 512 * 1024;
const CHANGED = Symbol('another window saved a change');

const text = value => value === undefined ? null : JSON.stringify(value);
const value = saved => saved === null ? undefined : JSON.parse(saved);
const same = (a, b) => a === b || Boolean(a && b && typeof a === 'object' && typeof b === 'object')
  && Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length
  && Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
const word = part => typeof part === 'string' ? part : null;
const others = rest => Object.keys(rest).length ? JSON.stringify(rest) : null;

// The columns of each table, in the order of VaultDatabase.kt. A part that this version does not know goes into the last.
const columns = {
  vaults: row => [row.id, word(row.header?.vaultId), word(row.owner), word(row.cloud), JSON.stringify(row)],
  records({ profile, id, envelope, synced, conflict, ...rest }) {
    // Most records are the same on the server, so the envelope is saved once.
    const frame = synced && envelope && same(synced.envelope, envelope) ? { ...synced, envelope: true } : synced;
    return [profile, id, Number.isSafeInteger(envelope?.revision) ? envelope.revision : null, text(envelope), text(frame), text(conflict), others(rest)];
  },
  outbox: ({ profile, id, revision, envelope, parent, ...rest }) => [profile, id, revision, text(envelope), text(parent), others(rest)],
};
const rows = {
  vaults: saved => JSON.parse(saved[4]),
  records([profile, id, , envelope, synced, conflict, rest]) {
    const row = { profile, id, envelope: value(envelope), synced: value(synced), conflict: value(conflict), ...value(rest) };
    if (row.synced?.envelope === true) row.synced.envelope = row.envelope;
    return plain(row);
  },
  outbox: ([profile, id, revision, envelope, parent, rest]) =>
    plain({ profile, id, revision, envelope: value(envelope), parent: value(parent), ...value(rest) }),
};

/** One change for the app: the row under its key, or only the key to delete it. */
function change(name, key, row) {
  const parts = [key].flat();
  if (!parts.every((part, at) => at === 2 ? Number.isSafeInteger(part) : typeof part === 'string')) throw new VaultUiError('error.storageCanceled');
  return [name, parts, row ? columns[name](row) : null];
}
const saving = (name, row) => change(name, keyOf[name](row), plain(row));

function* messages(changes) {
  let part = [], size = 0;
  for (const next of changes) {
    const length = JSON.stringify(next).length;
    if (part.length && size + length > MESSAGE_SIZE) {
      yield part;
      part = [];
      size = 0;
    }
    part.push(next);
    size += length;
  }
  if (part.length) yield part;
}

const ask = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** Runs one change of an IndexedDB database and waits until it is on the disk. */
async function write(db, work) {
  const change = db.transaction(tableNames, 'readwrite', { durability: 'strict' });
  const done = new Promise((resolve, reject) => {
    change.oncomplete = resolve;
    change.onabort = () => reject(change.error ?? new VaultUiError('error.storageCanceled'));
  });
  done.catch(() => {});
  await work(name => change.objectStore(name));
  await done;
}

async function* savedRows(db, name) {
  let range;
  for (;;) {
    const found = await ask(db.transaction(name).objectStore(name).getAll(range, 200));
    if (!found.length) return;
    yield found;
    range = IDBKeyRange.lowerBound(keyOf[name](found.at(-1)), true);
  }
}

async function* nativeRows(native, name, profile, revision) {
  let from = 0;
  let next = native.load({ table: name, profile, from });
  while (next) {
    const page = await next;
    if (page.revision !== revision) throw CHANGED;
    from += page.rows.length;
    // The app prepares the next part while the page reads this one.
    next = page.more && native.load({ table: name, profile, from });
    if (next) next.catch(() => {}); // Nobody waits for it when this one is the last that is used.
    if (page.rows.length) yield page.rows.map(rows[name]);
  }
}

/** Checks rows from the app against the same rows in IndexedDB, field by field. */
async function compare(db, found) {
  const saved = db.transaction(tableNames);
  const originals = await Promise.all(found.map(([name, row]) => ask(saved.objectStore(name).get(keyOf[name](row)))));
  if (!found.every(([, row], at) => originals[at] && same(row, plain(originals[at])))) throw new VaultUiError('error.storageCanceled');
}

const count = (db, name) => ask(db.transaction(name).objectStore(name).count());

/** Copies every row into the app, compares each one with the original, and then lets the app take over. */
async function moveIn(native, db, token) {
  for (const name of tableNames) {
    for await (const found of savedRows(db, name)) {
      for (const changes of messages(found.map(row => saving(name, row)))) await native.stage({ token, changes });
    }
  }
  const counts = Object.fromEntries(tableNames.map(name => [name, 0]));
  for (let after = 0; ;) {
    const page = await native.staged({ token, after });
    await compare(db, page.rows.map(([name, saved]) => [name, rows[name](saved)]));
    for (const [name] of page.rows) counts[name]++;
    if (!page.more) break;
    after = page.after;
  }
  for (const name of tableNames) if (await count(db, name) !== counts[name]) throw new VaultUiError('error.storageCanceled');
  await native.finishMove({ token, counts });
}

/** The way back: copies every row of the app into a database of its own, because the old one is out of date. */
async function moveBack(native, db, token) {
  const { revision } = await native.status();
  await write(db, store => { for (const name of tableNames) store(name).clear(); });
  for (const name of tableNames) {
    for await (const found of nativeRows(native, name, undefined, revision)) {
      await write(db, store => { for (const row of found) store(name).add(row); });
    }
  }
  for (const name of tableNames) {
    let copied = 0;
    for await (const found of nativeRows(native, name, undefined, revision)) {
      await compare(db, found.map(row => [name, row]));
      copied += found.length;
    }
    if (await count(db, name) !== copied) throw new VaultUiError('error.storageCanceled');
  }
  await native.finishBack({ token, revision });
}

/**
 * Older copies stay for the case that the app has to go back. A vault that was deleted here, or that has another
 * password now, leaves them: they could still be opened with the old password.
 */
async function cleanOldCopies(openDatabase, names, vaults) {
  for (const name of names) {
    const db = await openDatabase(name);
    try {
      const gone = (await ask(db.transaction('vaults').objectStore('vaults').getAll()))
        .filter(old => !same(old.header, vaults.find(item => item.id === old.id)?.header));
      if (gone.length) await write(db, store => {
        for (const { id } of gone) {
          store('vaults').delete(id);
          for (const other of ['records', 'outbox']) store(other).delete(IDBKeyRange.bound([id], [id, []]));
        }
      });
    } finally {
      db.close();
    }
  }
}

/**
 * Cleans the older copies whenever a vault left or got another password. What failed is tried again with the next change
 * of a vault and when the app comes back to the front, and at the next start.
 */
function cleaner(openDatabase, names) {
  let wanted, done;
  const headersOf = vaults => JSON.stringify(vaults.map(({ id, header }) => [id, header]));
  const clean = async () => {
    const vaults = wanted, headers = headersOf(vaults);
    if (!names.length || headers === done) return;
    try {
      await cleanOldCopies(openDatabase, names, vaults);
      // An older cleaning can end after a newer one.
      if (headers === headersOf(wanted)) done = headers;
    } catch { /* See above. */ }
  };
  if (names.length) document.addEventListener('visibilitychange', () => { if (wanted && !document.hidden) clean(); });
  return vaults => {
    wanted = vaults;
    return clean();
  };
}

/** Runs the operations of VaultStore on the database of the app, one after the other as IndexedDB does. */
function runner(native, vaultsChanged) {
  // The sealed rows that this page has read. They count until another window saves something.
  let revision, cache = new Map();
  let last = Promise.resolve();

  async function save(changes) {
    const parts = [...messages(changes)];
    if (parts.length === 1) return native.apply({ base: revision, changes: parts[0] });
    const { token } = await native.begin();
    try {
      for (const part of parts) await native.stage({ token, changes: part });
      return await native.apply({ base: revision, token });
    } catch (error) {
      await native.cancel({ token }).catch(() => {});
      throw error;
    }
  }

  async function attempt(names, mode, operation) {
    const now = (await native.status()).revision;
    if (now !== revision) cache = new Map();
    revision = now;
    const changed = new Map();
    const open = name => async (owner, writing) => {
      const place = JSON.stringify([name, owner]);
      if (changed.has(place)) return changed.get(place).rows;
      if (!cache.has(place)) {
        const loaded = new Map();
        for await (const page of nativeRows(native, name, owner, now)) {
          for (const row of page) loaded.set(JSON.stringify(keyOf[name](row)), row);
        }
        cache.set(place, loaded);
      }
      if (!writing) return cache.get(place);
      // The operation works on a copy, in case it fails or another window was faster.
      changed.set(place, { name, before: cache.get(place), rows: new Map(cache.get(place)) });
      return changed.get(place).rows;
    };
    const result = await operation(...names.map(name => table(name, open(name))));
    if (mode === 'readonly') return result;

    const changes = [];
    for (const { name, before, rows: after } of changed.values()) {
      for (const key of before.keys()) if (!after.has(key)) changes.push(change(name, JSON.parse(key)));
      for (const [key, row] of after) if (row !== before.get(key)) changes.push(saving(name, row));
    }
    if (!changes.length) return result;
    const answer = await save(changes);
    if (!answer.saved) throw CHANGED;
    revision = answer.revision;
    for (const [place, { rows: after }] of changed) cache.set(place, after);
    const vaults = [...changed.values()].find(({ name }) => name === 'vaults');
    if (vaults) await vaultsChanged([...vaults.rows.values()]);
    return result;
  }

  async function run(...operation) {
    for (let tries = 1; tries <= 30; tries++) {
      try {
        return await attempt(...operation);
      } catch (error) {
        if (error !== CHANGED) throw error;
        // Another window was faster. Different pauses keep the two from meeting again and again.
        await new Promise(resolve => setTimeout(resolve, Math.random() * 20 * tries));
      }
    }
    throw new VaultUiError('error.storageCanceled');
  }

  return (...operation) => {
    const result = last.then(() => run(...operation));
    last = result.catch(() => {});
    return result;
  };
}

/**
 * Opens the place where the vaults are: `transact` for the database of the app, or `db` for the IndexedDB of the page,
 * with `vaultsChanged` to call after a change of the vaults there.
 * The app decides. If it asks for a move that fails, the vaults stay where they were, and a later start tries again.
 */
export async function openAndroidStore(openDatabase, plugin = registerPlugin('HirzStore')) {
  const native = Object.fromEntries(['open', 'begin', 'stage', 'staged', 'finishMove', 'finishBack', 'cancel', 'discard',
    'status', 'load', 'apply'].map(name => [name, options => plugin[name](options ?? {}).catch(() => {
    throw new VaultUiError('error.storageCanceled');
  })]));

  let place = await native.open({ move: true });
  if (place.token) {
    let db;
    try {
      db = await openDatabase(place.role === 'back' ? place.target : place.database);
      await (place.role === 'back' ? moveBack : moveIn)(native, db, place.token);
    } catch {
      await native.cancel({ token: place.token }).catch(() => {});
    } finally {
      db?.close();
    }
    // The app knows how it ended, also when its last answer did not arrive.
    place = await native.open({ move: false });
  }

  const clean = cleaner(openDatabase, place.old);
  if (place.role === 'native') {
    const transact = runner(native, clean);
    await clean(await transact(['vaults'], 'readonly', store => store.getAll()));
    return { transact };
  }
  const db = await openDatabase(place.database);
  if (!place.old.length) return { db };
  await native.discard().catch(() => {});
  const vaultsChanged = async () => clean(await ask(db.transaction('vaults').objectStore('vaults').getAll()));
  await vaultsChanged();
  return { db, vaultsChanged };
}
