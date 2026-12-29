import { VaultUiError } from '../errors.js';

export const tableNames = ['vaults', 'records', 'outbox'];

export const keyOf = {
  vaults: row => row.id,
  records: row => [row.profile, row.id],
  outbox: row => [row.profile, row.id, row.revision],
};

/** A copy of a row that JSON can hold. Anything else, such as bytes, stops the change instead of getting lost. */
export function plain(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Array.from(value, plain);
  if (typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).filter(entry => entry[1] !== undefined).map(([key, part]) => [key, plain(part)]));
  }
  throw new VaultUiError('error.storageCanceled');
}

/**
 * One table of VaultStore over rows in memory, with the parts of an IndexedDB object store that VaultStore uses.
 * `open(owner, writing)` gives the rows of one vault, or all the vaults, as a Map from the text of the key to the row.
 */
export function table(name, open) {
  const ownerOf = target => target instanceof IDBKeyRange ? target.lower[0] : Array.isArray(target) ? target[0] : undefined;
  const rowsOf = (target, writing) => open(name === 'vaults' ? undefined : ownerOf(target), writing);
  const save = async (row, adding) => {
    const target = keyOf[name](row);
    const rows = await rowsOf(target, true);
    if (adding && rows.has(JSON.stringify(target))) throw new VaultUiError('error.storageCanceled');
    rows.set(JSON.stringify(target), plain(row));
  };
  return {
    async get(target) {
      const row = (await rowsOf(target)).get(JSON.stringify(target));
      return row && plain(row);
    },
    getKey: async target => (await rowsOf(target)).has(JSON.stringify(target)) ? target : undefined,
    getAll: async range => [...(await rowsOf(range)).values()].filter(row => !range || range.includes(keyOf[name](row)))
      .sort((a, b) => indexedDB.cmp(keyOf[name](a), keyOf[name](b))).map(plain),
    add: row => save(row, true),
    put: row => save(row, false),
    async delete(target) {
      const rows = await rowsOf(target, true);
      if (!(target instanceof IDBKeyRange)) return void rows.delete(JSON.stringify(target));
      for (const [text, row] of rows) if (target.includes(keyOf[name](row))) rows.delete(text);
    },
  };
}
