"""Where the pages of the browser tests that imitate the Android app keep their vaults."""
from pathlib import Path

# Where the app keeps the sign-in for uploads in the background: `fixture.sync`. Every imitated app needs this part.
SYNC = ''';
(() => {
    const { PluginHeaders, nativePromise } = window.Capacitor;
    PluginHeaders.push({ name: 'HirzSync', methods: ['keep', 'forget'].map(name => ({ name, rtype: 'promise' })) });
    window.Capacitor.nativePromise = async (plugin, method, options) => {
        if (plugin !== 'HirzSync') return nativePromise(plugin, method, options);
        if (localStorage.getItem('fixture.fail') === method) throw new Error('Not possible now');
        const saved = JSON.parse(localStorage.getItem('fixture.sync'));
        if (method === 'keep') localStorage.setItem('fixture.sync', JSON.stringify(options));
        else if (saved?.uid === options.uid) localStorage.removeItem('fixture.sync');
        return {};
    };
})();'''

# An app that keeps the vaults in IndexedDB, as before the move or when one fails. Goes after the rest of the imitated app.
# tests/vault-store checks the database of the app.
STORE = ''';
(() => {
    const { PluginHeaders, nativePromise } = window.Capacitor;
    PluginHeaders.push({ name: 'HirzStore', methods: [{ name: 'open', rtype: 'promise' }] });
    window.Capacitor.nativePromise = async (plugin, method, options) => plugin === 'HirzStore'
        ? { role: 'indexeddb', database: 'password-vault', old: [] } : nativePromise(plugin, method, options);
})();''' + SYNC

# The database of the app instead, which stays when the page opens again. `fixture.vaultStore` is the VAULT_STORE of the
# build: `off` or `move`. While `fixture.storageBroken` is set, the app cannot open its database.
DATABASE = ';(() => { const real = window.Capacitor;' + (
    Path(__file__).resolve().parents[2] / 'tests/vault-store/stand-in.js').read_text(encoding='utf-8') + '''
    const { PluginHeaders: [header], nativePromise: answer } = window.Capacitor;
    delete globalThis.__TAURI_INTERNALS__;
    window.Capacitor = real;
    real.PluginHeaders = [...real.PluginHeaders.filter(item => item.name !== 'HirzStore'), header];
    const other = real.nativePromise;
    const kept = localStorage.getItem('fixture.database');
    if (kept) storeControl.disk = JSON.parse(kept);
    real.nativePromise = async (plugin, method, options) => {
        if (plugin !== 'HirzStore') return other(plugin, method, options);
        if (localStorage.getItem('fixture.storageBroken')) throw new Error('The storage of the vaults did not answer');
        storeControl.mode(localStorage.getItem('fixture.vaultStore') ?? 'off');
        const result = await answer(plugin, method, options);
        localStorage.setItem('fixture.database', JSON.stringify(storeControl.disk));
        return result;
    };
})();''' + SYNC
