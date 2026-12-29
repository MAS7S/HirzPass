import { invoke, isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';
import { keyOf, table } from './tables.js';

export { invoke, isTauri };

export async function runDesktopTransaction(names, mode, operation) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { revision, data } = await invoke('read_store');
    const tables = new Map(names.map(name => [name, new Map(data[name].map(row => [JSON.stringify(keyOf[name](row)), row]))]));
    const result = await operation(...names.map(name => table(name, () => tables.get(name))));
    for (const [name, rows] of tables) data[name] = [...rows.values()];
    if (mode === 'readonly' || await invoke('write_store', { revision, data })) return result;
  }
  throw new VaultUiError('error.storageCanceled');
}
