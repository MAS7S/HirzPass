// The checks of the vault storage on every platform. They run in a page: in Chromium with a stand-in for the Android app
// (stand-in.js, started by tests/pwa-e2e.py) and in the real app on a phone (VaultStoreTest.kt). Both give `storeControl`:
//   reset(mode)  forgets everything in the database of the app, and uses this mode from now on
//   mode(mode)   changes only the mode
// Every check returns nothing, or throws an error that says what differs. All vaults here are made up.
import { openVaultStore } from '../../web/src/storage/vault-store.js';
import { synchronize } from '../../web/src/sync/replica.js';

const OLD = 'password-vault', RETURNED = 'password-vault-returned';
const TABLES = ['vaults', 'records', 'outbox'];

const ask = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** The same text for the same data. A field without a value counts as missing, as it does for the app. */
function textOf(value) {
  if (Array.isArray(value)) return `[${value.map(textOf)}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${textOf(value[key])}`)}}`;
  }
  return JSON.stringify(value) ?? 'missing';
}

function equal(found, expected, what) {
  const [a, b] = [textOf(found), textOf(expected)];
  if (a === b) return;
  let at = 0;
  while (a[at] === b[at]) at++;
  throw new Error(`${what}: found ...${a.slice(Math.max(0, at - 80), at + 120)}... instead of ...${b.slice(Math.max(0, at - 80), at + 120)}...`);
}

async function inDatabase(name, mode, work) {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('vaults', { keyPath: 'id' });
    opening.result.createObjectStore('records', { keyPath: ['profile', 'id'] });
    opening.result.createObjectStore('outbox', { keyPath: ['profile', 'id', 'revision'] });
  };
  const db = await ask(opening);
  try {
    return await work(Object.fromEntries(TABLES.map(table => [table, db.transaction(TABLES, mode).objectStore(table)])));
  } finally {
    db.close();
  }
}
const databaseRows = async (name = OLD) => inDatabase(name, 'readonly', async tables =>
  Object.fromEntries(await Promise.all(TABLES.map(async table => [table, await ask(tables[table].getAll())]))));
const fill = (rows, name = OLD) => inDatabase(name, 'readwrite', tables => Promise.all(TABLES.map(async table => {
  await ask(tables[table].clear());
  await Promise.all((rows[table] ?? []).map(row => ask(tables[table].put(row))));
})));

async function storeRows(store) {
  const vaults = (await store.profiles()).sort((a, b) => a.id < b.id ? -1 : 1);
  const [records, outbox] = await Promise.all(['list', 'pending'].map(async part =>
    (await Promise.all(vaults.map(item => store[part](item.id)))).flat()));
  return { vaults, records, outbox };
}

/** Opens the store as another platform does. */
async function openAs(platform) {
  const { Capacitor } = globalThis;
  const getPlatform = Capacitor?.getPlatform;
  if (platform === 'web' && Capacitor) Capacitor.getPlatform = () => 'web';
  if (platform === 'windows') globalThis.isTauri = true;
  try {
    return await openVaultStore();
  } finally {
    if (getPlatform) Capacitor.getPlatform = getPlatform;
    delete globalThis.isTauri;
  }
}
const isNative = store => !store.db;
async function openNative() {
  const store = await openVaultStore();
  if (!isNative(store)) throw new Error('the vaults are not in the app');
  return store;
}

// Made-up data in every form that the app saves.
const letters = (seed, length) => Array.from({ length }, (_, at) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'[(seed * 31 + at * at * 7 + at) % 64]).join('');
const sealed = (seed, revision = 1, length = 60) => ({ version: 1, revision, nonce: letters(seed, 32), ciphertext: letters(seed + revision, length) });
const headerOf = seed => ({ version: 1, vaultId: `vault-${seed}`, salt: letters(seed, 22), nonce: letters(seed + 1, 32), ciphertext: letters(seed + 2, 64) });
const frameOf = (id, envelope, seconds = 1700000000) => ({ id, envelope, updatedAt: seconds ? { seconds, nanoseconds: 123456000 } : null });
const vaultOf = (seed, more) => ({ id: `profile-${seed}`, header: headerOf(seed), created: 1700000000000 + seed, settings: { autolock: '5' }, ...more });

/** Two accounts, waiting changes, conflicts, an unfinished password change, an old fingerprint and unknown fields. */
function exampleRows(count = 40) {
  const vaults = [
    vaultOf(1, { cloud: 'project:one', cursor: { seconds: 1700000001, nanoseconds: 5 }, name: 'خزنة 🔐 "a\\b"\u0000\n', nameEnvelope: sealed(9),
      recovery: { version: 2, salt: 's', nonce: 'n', ciphertext: 'c' }, shownCode: { nonce: 'n', state: 'saving' },
      passkey: { credentialId: 'ab', native: true, method: 'android-keystore-per-use', envelope: { version: 1, nonce: 'n', ciphertext: 'c' } } }),
    vaultOf(2, { owner: 'project:two', linking: 'project:two', rotation: headerOf(22), recoveryNotice: 'lost', cloud: undefined,
      passkey: { credentialId: 'cd', native: true, method: 'android-keystore' }, nameEdit: 'edit',
      deviceBackup: { directory: { kind: 'android-saf', treeUri: 'content://x', folderId: 'y' }, off: false, slot: 1, savedAt: 5 } }),
    vaultOf(3, { released: true, laterField: { list: [1, 2.5, -3, null, true, ''], deep: { empty: {}, none: [] } }, name: 'cut \ud83d' }),
  ];
  const records = [], outbox = [];
  for (const { id: profile } of vaults) {
    for (let at = 0; at < count; at++) {
      const id = `${letters(at, 8)}-${at}`, envelope = sealed(at, 1 + at % 4, 40 + at * 13 % 900);
      const kind = at % 5;
      records.push({ profile, id, envelope, ...(kind && { synced: frameOf(id, kind === 1 ? sealed(at, 1) : envelope, kind === 2 ? 0 : undefined) }),
        ...(kind === 3 && { conflict: frameOf(id, sealed(at + 500, 9)) }), ...(at === 7 && { laterField: ['kept'] }) });
      if (kind < 2) for (let revision = 1; revision <= envelope.revision; revision++) {
        outbox.push({ profile, id, revision, envelope: sealed(at, revision), parent: revision > 1 ? sealed(at, revision - 1) : at % 2 ? null : undefined });
      }
    }
  }
  return { vaults, records, outbox };
}

/** Every operation of VaultStore, with what each one answered and saved. */
async function operations(store) {
  const log = [];
  const step = async (name, work) => {
    const answer = await work().then(value => ({ value }), error => ({ error: error.key === 'error.storageCanceled' ? 'failed' : error.key ?? 'failed' }));
    log.push({ name, answer, rows: await storeRows(store) });
  };
  const id = 'profile-1', cloud = 'project:one';
  const first = sealed(1), second = sealed(1, 2), third = sealed(1, 3);
  await step('empty', () => store.profiles());
  await step('install', () => store.install(vaultOf(1), [{ id: 'b', envelope: first }, { id: 'a', envelope: first, synced: frameOf('a', first) }]));
  await step('install again', () => store.install(vaultOf(1), [{ id: 'c', envelope: first }]));
  await step('install cloud', () => store.installCloud(vaultOf(2, { cloud }), [{ id: 'a', envelope: first, synced: frameOf('a', first) }]));
  await step('install cloud again', () => store.installCloud({ ...vaultOf(3, { cloud }), header: headerOf(2) }, []));
  await step('install another cloud vault', () => store.installCloud({ ...vaultOf(3, { cloud }), header: { ...headerOf(2), salt: 'x' } }, []));
  await step('append', () => store.append(id, [{ id: 'c', envelope: first }, { id: 'd', envelope: first }]));
  await step('append twice', () => store.append(id, [{ id: 'e', envelope: first }, { id: 'c', envelope: first }]));
  await step('append a later revision', () => store.append(id, [{ id: 'f', envelope: second }]));
  await step('append without a vault', () => store.append('none', [{ id: 'f', envelope: first }]));
  await step('update', () => store.updateProfile(id, current => ({ cloud, owner: undefined, created: current.created + 1 })));
  await step('update nothing', () => store.updateProfile('none', () => ({})));
  await step('update stopped', () => store.updateProfile(id, () => { throw new Error('stop'); }));
  await step('commit', () => store.commit(id, 'b', first, second));
  await step('commit an old one', () => store.commit(id, 'b', first, second));
  await step('commit a wrong revision', () => store.commit(id, 'b', second, sealed(1, 9)));
  await step('commit a new record', () => store.commit(id, 'g', undefined, first));
  await step('receive my change', () => store.receive(id, [frameOf('b', first, 0)]));
  await step('receive another change', () => store.receive(id, [frameOf('c', sealed(8, 2)), frameOf('new', first)]));
  await step('receive an older change', () => store.receive(id, [frameOf('c', sealed(8, 1))]));
  await step('commit over a conflict', () => store.commit(id, 'c', first, second));
  await step('resolve', () => store.commit(id, 'c', first, sealed(4, 3), frameOf('c', sealed(8, 2))));
  await step('receive all', () => store.receive(id, [frameOf('b', second), frameOf('c', sealed(4, 3)), frameOf('b', third)]));
  await step('receive without a cloud', async () => { await store.updateProfile(id, () => ({ cloud: undefined })); await store.receive(id, [frameOf('b', third)]); });
  await step('detach an old view', () => store.detachProfile(id, headerOf(1), [], []));
  await step('detach', async () => store.detachProfile(id, headerOf(1), await store.list(id), [{ id: 'z', envelope: first }]));
  await step('remove another header', () => store.removeProfile(id, headerOf(9)));
  await step('remove if not', () => store.removeProfileIf(id, () => false));
  await step('remove', () => store.removeProfile(id, headerOf(1)));
  await step('remove again', () => store.removeProfileIf(id, () => true));
  return log;
}

const control = () => globalThis.storeControl;
async function begin(rows, mode = 'move') {
  await control().reset(mode);
  await fill({}, RETURNED);
  await fill(rows);
}

export async function sameRules() {
  await begin({});
  const expected = await operations(await openAs('web'));
  await fill({});
  const store = await openNative();
  const found = await operations(store);
  for (const [at, step] of expected.entries()) equal(found[at], step, `after "${step.name}"`);
}

export async function sameRulesOnWindows() {
  await begin({});
  const expected = await operations(await openAs('web'));
  const found = await operations(await openAs('windows'));
  for (const [at, step] of expected.entries()) equal(found[at], step, `after "${step.name}"`);
}

/**
 * A cloud vault that was deleted and linked again begins again with the first revision of every item. A device that knew
 * the one before follows the new one, and its own waiting changes become conflicts or go up, but never get lost.
 */
async function newCloudVault(store, stop) {
  const kept = sealed(1, 5), deep = sealed(2, 5), mine = sealed(2, 6), fresh = sealed(3, 1), gone = sealed(4, 3), edited = sealed(5, 2), late = sealed(5, 3);
  const old = id => envelope => ({ id, envelope, synced: frameOf(id, envelope) });
  const cursor = { seconds: 1800000000, nanoseconds: 0 };
  await store.installCloud(vaultOf(9, { cloud: 'project:person', cloudSince: 1000, cursor }),
    [old('kept')(kept), old('deep')(deep), old('gone')(gone), old('edited')(edited)]);
  await store.commit('profile-9', 'deep', deep, mine);
  await store.commit('profile-9', 'fresh', undefined, fresh);
  await store.commit('profile-9', 'edited', edited, late); // Not in the new cloud vault any more.
  const cloud = new Map([['kept', frameOf('kept', sealed(11, 2), 1700000001)], ['deep', frameOf('deep', sealed(12, 1), 1700000002)]]);
  const remote = {
    created: 2000, asked: [], identity: () => 'project:person',
    getVault: async () => ({ header: headerOf(9), created: remote.created }),
    write: async (_, __, { id, envelope, parent }) => {
      const now = cloud.get(id);
      if (!now && parent) throw new Error(`a change of ${id} without what it changes`);
      if (!now || textOf(now.envelope) === textOf(parent)) cloud.set(id, frameOf(id, envelope, 1700000010));
      return cloud.get(id);
    },
    async *pull(_, from) { remote.asked.push(from); yield [cloud.get('kept')]; if (stop?.()) throw new Error('stopped'); yield [cloud.get('deep')]; },
  };
  const reseal = async rows => rows.map(({ id, envelope }) => ({ id, envelope: { ...envelope, revision: 1, nonce: letters(70, 32) } }));
  const sync = async () => synchronize({ store, remote, user: { uid: 'person' }, isCurrent: () => true, syncName: async () => {}, reseal,
    profile: (await store.profiles()).find(item => item.id === 'profile-9') });
  return { sync, cloud, remote, kept, mine, fresh, gone, late };
}

export async function followsNewCloudVault() {
  for (const platform of ['web', 'native', 'windows']) {
    // The stand-in for the file of Windows is not there on a phone.
    if (platform === 'windows' && !globalThis.storeControl?.disk) continue;
    await begin({});
    const store = platform === 'native' ? await openNative() : await openAs(platform);
    let stops = 1;
    const { sync, cloud, remote, mine, fresh, gone, late } = await newCloudVault(store, () => stops-- > 0);
    await sync().then(() => { throw new Error('went on'); }, () => {}); // It ends half way, and the next one goes on.
    equal((await store.profiles())[0].again, true, `${platform}: still to compare`);
    await sync();
    const rows = Object.fromEntries((await store.list('profile-9')).map(row => [row.id, row]));
    equal(Object.keys(rows).sort(), ['deep', 'edited', 'fresh', 'gone', 'kept'], `${platform}: every item`);
    equal(rows.kept.envelope, cloud.get('kept').envelope, `${platform}: the new state of an item without changes here`);
    equal([rows.deep.envelope, rows.deep.conflict.envelope], [mine, cloud.get('deep').envelope], `${platform}: a conflict to see`);
    equal(cloud.get('fresh').envelope, fresh, `${platform}: a new item goes up as it is`);
    for (const [id, before] of [['gone', gone], ['edited', late]]) {
      equal([cloud.get(id).envelope.revision, cloud.get(id).envelope.ciphertext], [1, before.ciphertext], `${platform}: ${id} goes up again`);
      equal(rows[id].envelope, cloud.get(id).envelope, `${platform}: ${id} here`);
    }
    equal((await store.pending('profile-9')).map(op => op.id), ['deep'], `${platform}: what still waits`);
    equal(remote.asked, [undefined, { seconds: 1700000001, nanoseconds: 123456000 }], `${platform}: read from the start`);
    const [{ again, cloudSince }] = await store.profiles();
    equal([again, cloudSince], [undefined, 2000], `${platform}: done`);

    // The user keeps this version, and it goes up as the next one of the new cloud vault.
    const chosen = sealed(20, 2);
    await store.commit('profile-9', 'deep', mine, chosen, rows.deep.conflict);
    await sync();
    equal([cloud.get('deep').envelope, await store.pending('profile-9')], [chosen, []], `${platform}: the chosen version`);
    await store.removeProfileIf('profile-9', () => true); // The file of Windows stays for the next check.
  }
}

/** A vault of a released version does not know since when its cloud vault exists. It only notes that, and reads nothing again. */
export async function notesItsCloudVault() {
  for (const platform of ['web', 'native']) {
    await begin({});
    const store = platform === 'native' ? await openNative() : await openAs(platform);
    const envelope = sealed(1, 5), cursor = { seconds: 1700000005, nanoseconds: 0 };
    await store.installCloud(vaultOf(9, { cloud: 'project:person', cursor }), [{ id: 'kept', envelope, synced: frameOf('kept', envelope) }]);
    const asked = [];
    const remote = { identity: () => 'project:person', getVault: async () => ({ header: headerOf(9), created: 2000 }),
      async *pull(_, from) { asked.push(from); } };
    for (let time = 0; time < 2; time++) await synchronize({ store, remote, user: { uid: 'person' }, isCurrent: () => true,
      syncName: async () => {}, profile: (await store.profiles())[0] });
    const [{ again, cloudSince }] = await store.profiles();
    equal([again, cloudSince, asked], [undefined, 2000, [cursor, cursor]], `${platform}: the same place to go on`);
    equal((await store.list('profile-9'))[0].synced, frameOf('kept', envelope), `${platform}: the item`);
  }
}

export async function movesEveryRow() {
  const rows = exampleRows();
  // A record without its vault is of no use, but it is not lost either.
  await begin({ ...rows, records: [...rows.records, { profile: 'gone', id: 'x', envelope: sealed(1) }] });
  const before = await databaseRows();
  const store = await openNative();
  before.records = before.records.filter(row => row.profile !== 'gone');
  equal(await storeRows(store), before, 'after the move');
  equal((await store.list('gone')).length, 1, 'a record without its vault');
  await store.commit('profile-1', 'mine', undefined, sealed(1));
  equal((await databaseRows()).records.length, before.records.length + 1, 'the old copy');
  equal((await (await openVaultStore()).list('profile-1')).some(row => row.id === 'mine'), true, 'a change after the move');
}

export async function staysWhenOff() {
  await begin(exampleRows(5), 'off');
  const store = await openVaultStore();
  equal(isNative(store), false, 'moved');
  await store.commit('profile-1', 'mine', undefined, sealed(1));
  await control().mode('move');
  const moved = await openVaultStore();
  equal(isNative(moved), true, 'moved');
  equal((await moved.list('profile-1')).some(row => row.id === 'mine'), true, 'the change before the move');
  await control().mode('off');
  equal(isNative(await openVaultStore()), true, 'still in the app');
}

export async function refusesWhatJsonLoses() {
  for (const lost of [new Uint8Array([1, 2]), new Date(0), [undefined], NaN]) {
    const rows = exampleRows(3);
    rows.vaults[1].passkey.salt = lost;
    await begin(rows);
    const before = await databaseRows();
    const store = await openVaultStore();
    equal(isNative(store), false, 'moved');
    equal(await databaseRows(), before, 'the rows');
  }
}

/** Stops the bridge at every message, once before the app got it and once before its answer arrived. */
async function interrupted(mode, prepare, check) {
  const { nativePromise } = globalThis.Capacitor;
  try {
    for (let at = 1; ; at++) {
      let reached = false;
      for (const lostAnswer of [false, true]) {
        await prepare();
        let calls = 0, dead = false;
        globalThis.Capacitor.nativePromise = async (plugin, method, options) => {
          if (plugin !== 'HirzStore') return nativePromise(plugin, method, options);
          if (dead) throw new Error('interrupted');
          if (++calls !== at) return nativePromise(plugin, method, options);
          reached = dead = true;
          if (lostAnswer) await nativePromise(plugin, method, options);
          throw new Error('interrupted');
        };
        await openVaultStore().catch(() => {}); // The app ends here.
        globalThis.Capacitor.nativePromise = nativePromise;
        await check(`${mode} stopped at message ${at}${lostAnswer ? ', answer lost' : ''}`);
      }
      if (!reached) return at - 1;
    }
  } finally {
    globalThis.Capacitor.nativePromise = nativePromise;
  }
}

export async function survivesInterruptedMoves() {
  const rows = exampleRows(12);
  const messages = await interrupted('move', () => begin(rows), async where => {
    await control().mode('off'); // What the app uses now, without another try.
    const store = await openVaultStore();
    equal(await storeRows(store), await databaseRows(), where);
    await store.commit('profile-1', 'mine', undefined, sealed(1));
    await control().mode('move');
    const later = await openVaultStore();
    equal(isNative(later), true, `${where}, next start`);
    equal((await storeRows(later)).records.length, rows.records.length + 1, `${where}, next start`);
  });
  if (messages < 6) throw new Error(`only ${messages} messages were stopped`);
}

/** A failure in the middle, while the page goes on: it must use one place, and the right one. */
export async function goesOnAfterOneFailure() {
  const { nativePromise } = globalThis.Capacitor;
  const rows = exampleRows(6);
  for (const failing of ['stage', 'staged', 'finishMove', 'cancel']) {
    for (const lostAnswer of [false, true]) {
      await begin(rows);
      globalThis.Capacitor.nativePromise = async (plugin, method, options) => {
        if (plugin !== 'HirzStore' || (method !== failing && !(failing === 'cancel' && method === 'stage'))) return nativePromise(plugin, method, options);
        if (lostAnswer) await nativePromise(plugin, method, options);
        throw new Error('failed');
      };
      const store = await openVaultStore().finally(() => { globalThis.Capacitor.nativePromise = nativePromise; });
      await store.commit('profile-1', 'mine', undefined, sealed(1));
      equal(isNative(store), failing === 'finishMove' && lostAnswer, `${failing} ${lostAnswer}: moved`);
      const later = await openVaultStore();
      equal((await later.list('profile-1')).filter(row => row.id === 'mine').length, 1, `${failing} ${lostAnswer}: the change`);
    }
  }
}

export async function forgetsOldCopies() {
  await begin(exampleRows(8));
  const before = await databaseRows();
  const store = await openNative();
  await store.updateProfile('profile-2', () => ({ settings: { autolock: '1' } }));
  equal((await databaseRows()).vaults.length, 3, 'after a change of the settings');
  await store.updateProfile('profile-2', current => ({ header: current.rotation, rotation: undefined }));
  let old = await databaseRows();
  equal(old.vaults.map(item => item.id), ['profile-1', 'profile-3'], 'after a new password');
  equal([...old.records, ...old.outbox].some(row => row.profile === 'profile-2'), false, 'rows after a new password');
  await store.removeProfile('profile-1', headerOf(1));
  equal((await databaseRows()).vaults.map(item => item.id), ['profile-3'], 'after the vault was deleted');

  // The page ended between the change and the cleaning.
  const { nativePromise } = globalThis.Capacitor;
  const open = indexedDB.open;
  indexedDB.open = () => { throw new Error('ended'); };
  try { await store.removeProfile('profile-3', headerOf(3)); } finally { indexedDB.open = open; }
  equal((await databaseRows()).vaults.length, 1, 'not cleaned yet');
  // The app comes back to the front, or starts again.
  document.dispatchEvent(new Event('visibilitychange'));
  for (let tries = 0; tries < 100 && (await databaseRows()).vaults.length; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  equal((await databaseRows()).vaults.length, 0, 'after the app came back');
  await fill({ vaults: before.vaults.filter(item => item.id === 'profile-3'), records: before.records.filter(row => row.profile === 'profile-3') });
  await openVaultStore();
  old = await databaseRows();
  equal([old.vaults, old.records, old.outbox].flat().length, 0, 'after the next start');
  equal(globalThis.Capacitor.nativePromise, nativePromise, 'bridge');
}

export async function twoWindows() {
  await begin(exampleRows(4));
  const windows = [await openNative(), await openNative()];
  await Promise.all(windows.map(store => store.updateProfile('profile-3', () => ({ count: 0 })).catch(() => {})));
  await Promise.all(windows.flatMap((store, side) => Array.from({ length: 15 }, async (_, at) => {
    await store.updateProfile('profile-3', current => ({ count: current.count + 1 }));
    await store.commit('profile-3', `new-${side}-${at}`, undefined, sealed(at));
  })));
  const [one, two] = await Promise.all(windows.map(storeRows));
  equal(one, two, 'both windows');
  equal(one.vaults.find(item => item.id === 'profile-3').count, 30, 'every change');
  equal(one.records.filter(row => row.id.startsWith('new-')).length, 30, 'every record');
  // Only one of two windows may save over the same record.
  const results = await Promise.allSettled(windows.map((store, side) => store.commit('profile-3', 'new-0-0', sealed(0), sealed(70 + side, 2))));
  equal(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected'], 'the same record');
}

/** A vault of several messages, while another window saves or the app stops answering in the middle. */
export async function readsOneStateInParts() {
  const { nativePromise } = globalThis.Capacitor;
  /** Lists the records in a new window, and runs `before` with the number of each part that it asks for. */
  const list = async before => {
    const reader = await openNative();
    let part = 0;
    globalThis.Capacitor.nativePromise = async (plugin, method, options) => {
      if (method === 'load') await before(++part);
      return nativePromise(plugin, method, options);
    };
    try { return await reader.list('profile-3'); } finally { globalThis.Capacitor.nativePromise = nativePromise; }
  };
  await begin(exampleRows(2));
  const other = await openNative();
  await other.append('profile-3', Array.from({ length: 80 }, (_, at) => ({ id: `large-${at}`, envelope: sealed(at, 1, 28000) })));
  let parts = 0;
  await list(part => { parts = part; });
  if (parts < 3) throw new Error(`only ${parts} parts`);
  for (let at = 1; at <= parts; at++) {
    // The other window adds a first and a last record.
    const ids = (await list(async part => {
      if (part !== at) return;
      globalThis.Capacitor.nativePromise = nativePromise;
      await other.append('profile-3', [' first', '~last'].map(id => ({ id: `${id}-${at}`, envelope: sealed(at) })));
    })).map(row => row.id);
    equal([new Set(ids).size, ids.length], [82 + 2 * at, 82 + 2 * at], `a change before part ${at}`);
  }
  for (let at = 1; at <= parts; at++) {
    const answer = await list(part => { if (part >= at) throw new Error('stopped'); }).then(() => 'a list', () => 'an error');
    equal(answer, 'an error', `stopped at part ${at}`);
  }
}

export async function pageKeepsItsOwnRows() {
  await begin(exampleRows(4));
  const store = await openNative();
  const [item] = await store.profiles();
  item.header.salt = 'changed by the page';
  (await store.list(item.id))[0].envelope.nonce = 'changed by the page';
  equal(await storeRows(store), await databaseRows(), 'after the page changed its copies');
}

export async function goesBack() {
  const rows = exampleRows(30);
  await begin(rows);
  const store = await openNative();
  await store.commit('profile-1', 'later', undefined, sealed(5));
  await store.updateProfile('profile-3', () => ({ name: 'renamed' }));
  await store.removeProfile('profile-2', headerOf(2));
  const expected = await storeRows(store);

  await control().mode('back');
  const back = await openVaultStore();
  equal(isNative(back), false, 'still in the app');
  equal(await storeRows(back), expected, 'after the way back');
  await back.commit('profile-1', 'latest', undefined, sealed(6));
  equal((await databaseRows()).records.some(row => row.id === 'later'), false, 'the oldest copy');
  const again = await openVaultStore();
  equal(isNative(again), false, 'the next start');

  // The vaults are in IndexedDB again, and the oldest copy still follows them.
  equal((await databaseRows()).vaults.map(item => item.id), ['profile-1', 'profile-3'], 'the oldest copy after the way back');
  await again.updateProfile('profile-3', () => ({ header: headerOf(9) }));
  equal((await databaseRows()).vaults.map(item => item.id), ['profile-1'], 'the oldest copy after a new password');
  await again.updateProfile('profile-3', () => ({ header: headerOf(3) }));

  await control().mode('move');
  const forward = await openVaultStore();
  equal(isNative(forward), true, 'moved again');
  equal((await forward.list('profile-1')).filter(row => ['later', 'latest'].includes(row.id)).length, 2, 'both changes');
  await forward.removeProfile('profile-3', headerOf(3));
  for (const name of [OLD, RETURNED]) {
    equal((await databaseRows(name)).vaults.map(item => item.id), ['profile-1'], `${name} after the vault was deleted`);
  }
}

export async function survivesInterruptedWayBack() {
  let expected;
  await interrupted('way back', async () => {
    await begin(exampleRows(10));
    const store = await openNative();
    await store.commit('profile-1', 'later', undefined, sealed(5));
    expected = await storeRows(store);
    await control().mode('back');
  }, async where => {
    await control().mode('off');
    equal(await storeRows(await openVaultStore()), expected, where);
    await control().mode('back');
    const back = await openVaultStore();
    equal(isNative(back), false, `${where}, next start`);
    equal(await storeRows(back), expected, `${where}, next start`);
  });
}

/** One change that needs many messages: an import of many items, and a large file. */
export async function savesLargeChanges() {
  await begin(exampleRows(2));
  const store = await openNative();
  const many = Array.from({ length: 1500 }, (_, at) => ({ id: `item-${at}`, envelope: sealed(at, 1, 700) }));
  await store.append('profile-3', many);
  await store.append('profile-3', Array.from({ length: 140 }, (_, at) => ({ id: `file-${at}`, envelope: sealed(at, 1, 28000) })));
  await store.append('profile-3', [{ id: 'one-more', envelope: sealed(1) }, ...many]).then(() => { throw new Error('saved twice'); }, () => {});
  const rows = await (await openVaultStore()).list('profile-3');
  equal(rows.length, 1642, 'every item');
  equal(rows.find(row => row.id === 'item-77').envelope, many[77].envelope, 'one item');
}

/** How long a large vault takes, in milliseconds. It decides nothing. */
export async function speed(items = 1000, chunks = 140) {
  const rows = { vaults: [vaultOf(1)], records: [], outbox: [] };
  for (let at = 0; at < items + chunks; at++) {
    const id = `${letters(at, 8)}-${at}`, envelope = sealed(at, 1, at < items ? 700 : 28000);
    rows.records.push({ profile: 'profile-1', id, envelope, synced: frameOf(id, envelope) });
  }
  await begin(rows);
  const times = {};
  const time = async (name, work) => { const from = performance.now(); const result = await work(); times[name] = Math.round(performance.now() - from); return result; };
  const old = await openAs('web');
  await time('old list', () => old.list('profile-1'));
  await time('old commit', () => old.commit('profile-1', 'mine', undefined, sealed(1)));
  await time('move', openNative);
  const later = await time('open', openNative);
  await time('first list', () => later.list('profile-1'));
  await time('next list', () => later.list('profile-1'));
  await time('commit', () => later.commit('profile-1', 'mine too', undefined, sealed(1)));
  return times;
}

const checks = { sameRules, movesEveryRow, staysWhenOff, refusesWhatJsonLoses, survivesInterruptedMoves, goesOnAfterOneFailure,
  forgetsOldCopies, twoWindows, readsOneStateInParts, pageKeepsItsOwnRows, goesBack, survivesInterruptedWayBack, savesLargeChanges,
  followsNewCloudVault, notesItsCloudVault };

/** The names of all checks, or the result of one: an empty text, or what went wrong. */
export const names = Object.keys(checks);
export async function run(name) {
  const unhandled = [];
  const note = ({ reason }) => { if (reason?.key === 'error.storageCanceled') unhandled.push(reason.stack); };
  addEventListener('unhandledrejection', note);
  try {
    await (checks[name] ?? { sameRulesOnWindows }[name])();
    await new Promise(resolve => setTimeout(resolve, 50));
    return unhandled.length ? `an error that nobody handled: ${unhandled[0]}` : '';
  } catch (error) {
    return `${error?.stack ?? error}`;
  } finally {
    removeEventListener('unhandledrejection', note);
  }
}
export { fill, exampleRows, storeRows, databaseRows, textOf, openVaultStore };
