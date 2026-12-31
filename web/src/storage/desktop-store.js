import { invoke, isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';
import { keyOf, table, tableNames } from './tables.js';

export { invoke, isTauri };

// The file as it was read last: sealed records, as the page always gets them. `stamp` says which state it is, and the
// app sends the file again only when it has another one. A large vault took seconds to read again for every question.
let kept;
let last = Promise.resolve();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The present state of the file. Without the records it is there much sooner, for example before Windows Hello. */
async function current(names) {
  const whole = names.some(name => name !== 'vaults');
  const usable = kept?.stamp && (!whole || kept.whole);
  const next = await invoke('read_store', { known: usable ? kept.stamp : null, whole: whole || Boolean(kept?.whole) });
  if (next) kept = { ...next, whole: tableNames.every(name => next.data[name]) };
  return kept;
}

const rowsOf = rows => new Map(rows.map(([name, list]) =>
  [name, new Map(list.map(row => [JSON.stringify(keyOf[name](row)), row]))]));
const sameRows = (before, after) => before.size === after.size
  && [...after].every(([key, row]) => before.get(key) === row || JSON.stringify(before.get(key)) === JSON.stringify(row));

async function transact(names, mode, operation) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { revision, data } = await current(names);
    const before = rowsOf(names.map(name => [name, data[name]]));
    const after = new Map([...before].map(([name, rows]) => [name, new Map(rows)]));
    const result = await operation(...names.map(name => table(name, () => after.get(name))));
    // Saving writes the whole file again, so what stays the same is not saved.
    if (mode === 'readonly' || names.every(name => sameRows(before.get(name), after.get(name)))) return result;
    const whole = await current(tableNames);
    if (whole.revision !== revision) continue;
    const next = { ...whole.data };
    for (const [name, rows] of after) next[name] = [...rows.values()];
    kept = undefined; // Until the app has said that it is saved, nobody knows what the file holds.
    try {
      const saved = await invoke('write_store', { revision, data: next });
      if (!saved) continue;
      if (saved.stamp) kept = { ...saved, data: next, whole: true };
      return result;
    } catch (error) {
      if (error !== 'storage.busy') throw error; // Another window of the app is just using the file.
      await pause(100 * (attempt + 1));
    }
  }
  throw new VaultUiError('error.storageCanceled');
}

/** One transaction after the other, so that each one sees what the one before it saved. */
export function runDesktopTransaction(names, mode, operation) {
  const result = last.then(() => transact(names, mode, operation));
  last = result.catch(() => {});
  return result;
}
