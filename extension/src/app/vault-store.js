import { openVaultStore as openStore } from '../../../web/src/storage/vault-store.js?original';
import { sendBackgroundMessage } from '../popup/rpc.js';
import { page } from './page-id.js';

export * from '../../../web/src/storage/vault-store.js?original';

/** The background worker first moves a vault that an older version of the extension saved in its own way. */
export async function openVaultStore() {
  await sendBackgroundMessage('hirz:prepareStore');
  const store = await openStore();
  // The other open pages show a saved change at once.
  for (const name of ['commit', 'append']) {
    const save = store[name];
    store[name] = async (...args) => {
      const result = await save.apply(store, args);
      void sendBackgroundMessage('hirz:itemsChanged', { page });
      return result;
    };
  }
  return store;
}
