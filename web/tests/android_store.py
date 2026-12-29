"""Where the pages of the browser tests that imitate the Android app keep their vaults."""

# The released app still answers that the vaults stay in IndexedDB. Goes after the rest of the imitated app.
# tests/vault-store checks the database of the app.
STORE = ''';
(() => {
    const { PluginHeaders, nativePromise } = window.Capacitor;
    PluginHeaders.push({ name: 'HirzStore', methods: [{ name: 'open', rtype: 'promise' }] });
    window.Capacitor.nativePromise = async (plugin, method, options) => plugin === 'HirzStore'
        ? { role: 'indexeddb', database: 'password-vault', old: [] } : nativePromise(plugin, method, options);
})();'''
