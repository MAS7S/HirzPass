// Stands in for the Android app (VaultDatabase.kt) and for the Windows app in a browser, so the checks of the storage run
// without a phone. The same checks also run with the real database on Android.
const copy = value => JSON.parse(JSON.stringify(value));
const KEYS = { vaults: 1, records: 2, outbox: 3 };
const PAGE = 25;

let mode, disk, place, moving;

globalThis.storeControl = {
  reset(next) {
    mode = next;
    disk = { native: false, revision: 0, database: 'password-vault', tables: { vaults: {}, records: {}, outbox: {} }, staged: {} };
  },
  mode(next) { mode = next; },
  // What the database of the app holds, for a test that opens the page again.
  get disk() { return disk; },
  set disk(saved) { disk = saved; },
};
storeControl.reset('move');

const need = (sound, problem) => { if (!sound) throw new Error(problem); };
const put = (tables, [name, key, row]) => {
  need(key.length === KEYS[name] && (!row || JSON.stringify(row.slice(0, key.length)) === JSON.stringify(key)), 'not a row');
  if (row) tables[name][JSON.stringify(key)] = row;
  else delete tables[name][JSON.stringify(key)];
};

const app = {
  open({ move }) {
    moving = undefined;
    disk.staged = {};
    place = disk.native ? 'native' : 'indexeddb';
    const role = move && mode === (disk.native ? 'back' : 'move') ? mode : place;
    const answer = { role, database: disk.database, target: 'password-vault-returned' };
    if (role === mode) {
      answer.token = moving = app.begin().token;
      if (role === 'back') disk.copied = answer.target;
    }
    answer.old = ['password-vault', disk.copied].filter(name => name && (disk.native || name !== disk.database));
    return answer;
  },
  begin() {
    const token = crypto.randomUUID();
    disk.staged[token] = [];
    return { token };
  },
  stage({ token, changes }) { need(disk.staged[token], 'ended'); disk.staged[token].push(...changes); return {}; },
  staged({ token, after }) {
    const rows = disk.staged[token].slice(after, after + PAGE).map(([name, , row]) => [name, row]);
    return { rows, after: after + rows.length, more: rows.length === PAGE };
  },
  finishMove({ token, counts }) {
    need(token === moving, 'ended');
    const tables = { vaults: {}, records: {}, outbox: {} };
    for (const change of disk.staged[token]) put(tables, change);
    for (const name of Object.keys(KEYS)) need(Object.keys(tables[name]).length === counts[name], 'a row is missing');
    disk = { ...disk, native: true, revision: disk.revision + 1, tables, staged: {} };
    return {};
  },
  finishBack({ token, revision }) {
    need(token === moving && disk.native && revision === disk.revision, 'changed');
    disk = { ...disk, native: false, database: 'password-vault-returned' };
    return {};
  },
  cancel({ token }) { delete disk.staged[token]; if (moving === token) moving = undefined; return {}; },
  discard() { if (!disk.native) disk.tables = { vaults: {}, records: {}, outbox: {} }; return {}; },
  status() { need(disk.native, 'not in use'); return { revision: disk.revision }; },
  load({ table, profile, from }) {
    need(disk.native, 'not in use');
    const rows = Object.entries(disk.tables[table]).map(([key, row]) => [JSON.parse(key), row])
      .filter(([key]) => profile === undefined || key[0] === profile).sort((a, b) => indexedDB.cmp(a[0], b[0])).map(([, row]) => row);
    return { revision: disk.revision, rows: rows.slice(from, from + PAGE), more: from + PAGE <= rows.length };
  },
  apply({ base, changes, token }) {
    need(disk.native, 'not in use');
    if (base !== disk.revision) return { saved: false, revision: disk.revision };
    const tables = copy(disk.tables);
    for (const change of token ? disk.staged[token] : changes) put(tables, change);
    disk = { ...disk, tables, revision: disk.revision + 1 };
    return { saved: true, revision: disk.revision };
  },
};

// What Capacitor puts into the page before the app starts.
globalThis.androidBridge = { postMessage() {} };
globalThis.Capacitor = {
  getPlatform: () => 'android',
  PluginHeaders: [{ name: 'HirzStore', methods: Object.keys(app).map(name => ({ name, rtype: 'promise' })) }],
  async nativePromise(_plugin, method, options) {
    await new Promise(resolve => setTimeout(resolve));
    return copy(app[method](copy(options)));
  },
};

let saved = { revision: 0, data: { vaults: [], records: [], outbox: [] } };
const stamp = () => `state-${saved.revision}`;
globalThis.__TAURI_INTERNALS__ = {
  async invoke(command, args) {
    if (command === 'read_store') {
      if (args.known === stamp()) return null;
      const { vaults } = saved.data;
      return copy({ stamp: stamp(), revision: saved.revision, data: args.whole ? saved.data : { vaults } });
    }
    need(command === 'write_store', 'unknown command');
    if (args.revision !== saved.revision) return null;
    saved = copy({ revision: args.revision + 1, data: args.data });
    return { stamp: stamp(), revision: saved.revision };
  },
};
