import { isTauri, runDesktopTransaction } from './desktop-store.js';
import { VaultUiError } from '../errors.js';
const RANGE = profile => IDBKeyRange.bound([profile], [profile, []]);

function request(result) {
  if (!(result instanceof IDBRequest)) return Promise.resolve(result);
  return new Promise((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}

export const sameEnvelope = (a, b) => Boolean(a && b && a.version === b.version &&
  a.revision === b.revision && a.salt === b.salt && a.nonce === b.nonce && a.ciphertext === b.ciphertext);

export const sameHeader = (a, b) => Boolean(a && b && ['version', 'vaultId', 'salt', 'nonce', 'ciphertext']
  .every(key => a[key] === b[key]));

async function openDatabase(name) {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => {
    const db = opening.result;
    db.createObjectStore('vaults', { keyPath: 'id' });
    db.createObjectStore('records', { keyPath: ['profile', 'id'] });
    db.createObjectStore('outbox', { keyPath: ['profile', 'id', 'revision'] });
  };
  const db = await request(opening);
  db.onversionchange = () => db.close();
  return db;
}

/** Opens the saved vaults: a file of the Windows app, the database of the Android app, or the IndexedDB of the browser. */
export async function openVaultStore() {
  if (isTauri()) return new VaultStore(null, runDesktopTransaction);
  if (globalThis.Capacitor?.getPlatform?.() === 'android') {
    const { openAndroidStore } = await import('./android-store.js');
    const { db, transact, vaultsChanged } = await openAndroidStore(openDatabase);
    return new VaultStore(db, transact, vaultsChanged);
  }
  return new VaultStore(await openDatabase('password-vault'));
}

class VaultStore {
  constructor(db, transact, vaultsChanged) {
    this.db = db;
    this.transact = transact;
    this.vaultsChanged = vaultsChanged;
  }

  async run(names, mode, op) {
    if (this.transact) return this.transact(names, mode, op);
    const tx = this.db.transaction(names, mode);
    const finished = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new VaultUiError('error.storageCanceled'));
    });
    try {
      const result = await op(...names.map(name => tx.objectStore(name)));
      await finished;
      // The change is saved, whatever happens to older copies.
      if (mode === 'readwrite' && names.includes('vaults')) await this.vaultsChanged?.().catch(() => {});
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* Already complete. */ }
      await finished.catch(() => {});
      throw error;
    }
  }

  profiles() {
    return this.run(['vaults'], 'readonly', store => request(store.getAll()));
  }

  install(profile, initial = []) {
    return this.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      await request(vaults.add(profile));
      for (const row of initial) {
        await request(records.add({ profile: profile.id, ...row }));
        if (!row.synced) await request(outbox.add({
          profile: profile.id, id: row.id, revision: row.envelope.revision, envelope: row.envelope, parent: null,
        }));
      }
    });
  }

  installCloud(profile, initial) {
    return this.run(['vaults', 'records'], 'readwrite', async (vaults, records) => {
      const existing = (await request(vaults.getAll())).find(item =>
        item.cloud === profile.cloud && item.header.vaultId === profile.header.vaultId);
      if (existing) {
        if (!sameHeader(existing.header, profile.header)) throw new VaultUiError('error.cloudMismatch');
        return existing;
      }
      await request(vaults.add(profile));
      for (const row of initial) await request(records.add({ ...row, profile: profile.id }));
      return profile;
    });
  }

  append(profile, initial) {
    return this.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      if (!await request(vaults.getKey(profile))) throw new VaultUiError('error.missingLocal');
      for (const row of initial) {
        if (!row.id || row.envelope.revision !== 1) throw new VaultUiError('error.revision');
        await request(records.add({ ...row, profile }));
        await request(outbox.add({ profile, id: row.id, revision: 1, envelope: row.envelope, parent: null }));
      }
    });
  }

  list(profile) {
    return this.run(['records'], 'readonly', store => request(store.getAll(RANGE(profile))));
  }

  pending(profile) {
    return this.run(['outbox'], 'readonly', store => request(store.getAll(RANGE(profile))));
  }

  async updateProfile(profile, change) {
    return this.run(['vaults'], 'readwrite', async store => {
      const current = await request(store.get(profile));
      if (!current) throw new VaultUiError('error.missingLocal');
      const next = { ...current, ...change(current) };
      await request(store.put(next));
      return next;
    });
  }

  removeProfile(profile, header) {
    return this.removeProfileIf(profile, current => {
      if (!sameHeader(current.header, header)) throw new VaultUiError('error.cloudMismatch');
      return true;
    });
  }

  removeProfileIf(profile, matches) {
    return this.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      const current = await request(vaults.get(profile));
      if (!current || !matches(current)) return;
      await request(vaults.delete(profile));
      await request(records.delete(RANGE(profile)));
      await request(outbox.delete(RANGE(profile)));
      return current;
    });
  }

  detachProfile(profile, header, snapshot, initial) {
    return this.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      const current = await request(vaults.get(profile));
      if (!sameHeader(current?.header, header)) throw new VaultUiError('error.cloudMismatch');
      const range = RANGE(profile);
      const latest = await request(records.getAll(range));
      if (latest.length !== snapshot.length || latest.some((row, index) => {
        const prior = snapshot[index];
        return row.id !== prior.id || !sameEnvelope(row.envelope, prior.envelope)
          || (row.conflict || prior.conflict) && !sameEnvelope(row.conflict?.envelope, prior.conflict?.envelope);
      })) throw new VaultUiError('error.recordChanged');
      await request(records.delete(range));
      await request(outbox.delete(range));
      for (const row of initial) {
        await request(records.add({ profile, ...row }));
        await request(outbox.add({ profile, id: row.id, revision: 1, envelope: row.envelope, parent: null }));
      }
      await request(vaults.put({ ...current, cloud: undefined, linking: undefined, further: undefined, cursor: undefined,
        cloudSince: undefined, again: undefined }));
    });
  }

  commit(profile, id, expected, envelope, resolving) {
    return this.run(['records', 'outbox', 'vaults'], 'readwrite', async (records, outbox, vaults) => {
      if (!await request(vaults.getKey(profile))) throw new VaultUiError('error.missingLocal');
      const current = await request(records.get([profile, id]));
      if (current ? !sameEnvelope(expected, current.envelope) : expected) throw new VaultUiError('error.recordChanged');
      const conflict = current?.conflict;
      if (resolving ? !sameEnvelope(resolving.envelope, conflict?.envelope) : conflict) {
        throw new VaultUiError('error.conflictChanged');
      }

      let synced = current?.synced;
      const parent = resolving?.envelope ?? current?.envelope;
      if (resolving) {
        synced = resolving;
        await request(outbox.delete(IDBKeyRange.bound([profile, id], [profile, id, []])));
      }
      await request(records.put({ profile, id, envelope, synced }));
      if (!sameEnvelope(envelope, resolving?.envelope)) {
        if (envelope.revision !== (parent?.revision ?? 0) + 1) throw new VaultUiError('error.revision');
        await request(outbox.add({ profile, id, revision: envelope.revision, envelope, parent }));
      }
    });
  }

  /**
   * Notes since when the cloud vault exists. When it was deleted and linked again since the last sync, its items began again
   * with the first revision, so nothing that was read before counts: `again` stays until everything was read and compared.
   */
  followCloud(profile, since) {
    return this.run(['vaults', 'records'], 'readwrite', async (vaults, records) => {
      const current = await request(vaults.get(profile));
      if (!current?.cloud) throw new VaultUiError('error.missingLocal');
      if (current.cloudSince === since) return current;
      const again = current.cloudSince !== undefined;
      if (again) {
        for (const row of await request(records.getAll(RANGE(profile)))) {
          await request(records.put({ ...row, synced: undefined, ...(row.conflict && { conflict: { ...row.conflict, before: true } }) }));
        }
      }
      const next = { ...current, cloudSince: since, ...(again && { again, cursor: undefined }) };
      await request(vaults.put(next));
      return next;
    });
  }

  /** The items that the new cloud vault does not have, once all of it was read. */
  notInCloud(profile) {
    return this.run(['records', 'outbox'], 'readonly', async (records, outbox) => {
      const first = new Map();
      for (const op of await request(outbox.getAll(RANGE(profile)))) if (!first.has(op.id)) first.set(op.id, op);
      return (await request(records.getAll(RANGE(profile)))).filter(({ id, synced, conflict }) =>
        !synced && (conflict ? conflict.before : !first.has(id) || first.get(id).parent));
    });
  }

  /** They go up as new ones, sealed again with the first revision. */
  sendAgain(profile, rows, sealed) {
    return this.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      for (const row of rows) {
        const current = await request(records.get([profile, row.id]));
        if (!sameEnvelope(current?.envelope, row.envelope) || current.synced) throw new VaultUiError('error.recordChanged');
        await request(records.delete(IDBKeyRange.bound([profile, row.id], [profile, row.id])));
        await request(outbox.delete(IDBKeyRange.bound([profile, row.id], [profile, row.id, []])));
      }
      for (const { id, envelope } of sealed) {
        await request(records.add({ profile, id, envelope }));
        await request(outbox.add({ profile, id, revision: envelope.revision, envelope, parent: null }));
      }
      await request(vaults.put({ ...await request(vaults.get(profile)), again: undefined }));
    });
  }

  // Reconcile the server frame atomically with changes made by other tabs.
  async receive(profile, frames) {
    return this.run(['records', 'outbox', 'vaults'], 'readwrite', async (records, outbox, vaults) => {
      const vault = await request(vaults.get(profile));
      if (!vault?.cloud) throw new VaultUiError('error.missingLocal');
      for (const frame of frames) {
        const { id, envelope } = frame;
        const current = await request(records.get([profile, id]));
        if (current && !vault.again && envelope.revision < Math.max(current.synced?.envelope.revision ?? 0,
          current.conflict?.envelope.revision ?? 0)) continue;
        const range = IDBKeyRange.bound([profile, id], [profile, id, []]);
        const pending = await request(outbox.getAll(range));
        const matching = pending.find(entry => sameEnvelope(entry.envelope, envelope));
        if (matching) {
          await request(outbox.delete(IDBKeyRange.bound([profile, id], [profile, id, matching.revision])));
          await request(records.put({ ...current, synced: frame, conflict: undefined }));
        } else if (pending.length) {
          if (!sameEnvelope(pending[0].parent, envelope)) {
            await request(records.put({ ...current, conflict: frame }));
          } else if (vault.again) await request(records.put({ ...current, synced: frame, conflict: undefined }));
        } else {
          await request(records.put({ profile, id, envelope, synced: frame }));
        }
      }
    });
  }
}
