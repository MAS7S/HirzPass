import { invoke, isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';

export { invoke, isTauri };

const keyFor = {
  vaults: row => row.id,
  records: row => [row.profile, row.id],
  outbox: row => [row.profile, row.id, row.revision],
};

function table(rows, key) {
  const index = target => rows.findIndex(row => indexedDB.cmp(key(row), target) === 0);
  return {
    get: target => rows[index(target)],
    getKey: target => index(target) >= 0 ? target : undefined,
    getAll: range => rows.filter(row => !range || range.includes(key(row)))
      .sort((a, b) => indexedDB.cmp(key(a), key(b))),
    add(row) {
      if (index(key(row)) >= 0) throw new VaultUiError('error.storageCanceled');
      rows.push(row);
    },
    put(row) {
      const position = index(key(row));
      if (position < 0) rows.push(row);
      else rows[position] = row;
    },
    delete(target) {
      if (target instanceof IDBKeyRange) {
        for (let position = rows.length - 1; position >= 0; position--) {
          if (target.includes(key(rows[position]))) rows.splice(position, 1);
        }
      } else {
        const position = index(target);
        if (position >= 0) rows.splice(position, 1);
      }
    },
  };
}

export async function runDesktopTransaction(names, mode, operation) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { revision, data } = await invoke('read_store');
    const result = await operation(...names.map(name => table(data[name], keyFor[name])));
    if (mode === 'readonly' || await invoke('write_store', { revision, data })) return result;
  }
  throw new VaultUiError('error.storageCanceled');
}
