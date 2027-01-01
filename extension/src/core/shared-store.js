import { VaultUiError } from '../../../web/src/errors.js';
import { openVaultStore, sameEnvelope, sameHeader } from '../../../web/src/storage/vault-store.js';
import { vaultOwner } from '../../../web/src/crypto/quick-unlock.js';
import { VAULT_CACHE_KEY, loadVaultCache as loadOldCache } from './storage.js';

// The pages of the extension are the pages of the app, with the app's own database. The background worker reads and writes
// the same database through this file, in the form that it has always used: one snapshot of the vault in use.
const ACCOUNT_KEY = 'hirz:account';
const VAULT_KEY = 'hirz:vaultInUse';
const RANGE = profile => IDBKeyRange.bound([profile], [profile, []]);
const ONE = (profile, id) => IDBKeyRange.bound([profile, id], [profile, id, []]);
const ask = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const sameParent = (a, b) => a === b || (!a && !b) || sameEnvelope(a, b);
const sameFrame = (a, b) => (!a && !b) || sameEnvelope(a?.envelope, b?.envelope);

/** The background worker keeps one waiting change per item. The app can keep a chain of them. */
function joinOutbox(entries) {
  const joined = new Map();
  for (const { id, revision, envelope, parent } of entries) {
    joined.set(id, { id, revision, envelope, parent: joined.has(id) ? joined.get(id).parent : parent ?? null });
  }
  return [...joined.values()];
}

function toRow({ id, envelope, synced, conflict }) {
  const updatedAt = sameEnvelope(synced?.envelope, envelope) ? synced.updatedAt : undefined;
  return { id, envelope, ...(updatedAt && { updatedAt }),
    ...(conflict && { conflict: { envelope: conflict.envelope, ...(conflict.updatedAt && { updatedAt: conflict.updatedAt }) } }) };
}

export function createSharedStore({ projectId, backend = globalThis.chrome?.storage?.local, open = openVaultStore,
  openVaultId = () => null } = {}) {
  let opening;
  let moving;
  const store = () => opening ??= open().catch(error => { opening = undefined; throw error; });
  const saved = async key => (await backend.get(key))?.[key];

  /** Moves the vault that an older version kept in the extension's own storage. It runs once. */
  function prepare() {
    return moving ??= (async () => {
      const old = await loadOldCache(backend).catch(() => null);
      if (!old?.header || !old.account?.cloud) return;
      const database = await store();
      const cloud = old.account.cloud;
      if (!(await database.profiles()).some(item => item.cloud === cloud && item.header.vaultId === old.header.vaultId)) {
        const prefs = (await saved('hirz:prefs')) ?? {};
        const pending = new Map((old.outbox ?? []).map(op => [op.id, op]));
        const { vaultId: _, ...biometric } = old.biometric ?? {};
        const profile = {
          id: crypto.randomUUID(), header: old.header, created: Date.now(), owner: cloud, cloud,
          ...(old.nameEnvelope && { nameEnvelope: old.nameEnvelope }), ...(old.cursor && { cursor: old.cursor }),
          ...(old.biometric && { passkey: { provider: 'webauthn', ...biometric } }),
          settings: { ...(prefs.autoLockMinutes && { autolock: String(prefs.autoLockMinutes) }) },
        };
        await database.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
          await ask(vaults.add(profile));
          for (const { id, envelope, updatedAt, conflict } of old.records) {
            const op = pending.get(id);
            const synced = op ? op.parent && { id, envelope: op.parent } : { id, envelope, updatedAt };
            await ask(records.add({ profile: profile.id, id, envelope, ...(synced && { synced }),
              ...(conflict && { conflict: { id, ...conflict } }) }));
            if (op) await ask(outbox.add({ profile: profile.id, ...op }));
          }
        });
      }
      await backend.remove(VAULT_CACHE_KEY);
    })().catch(error => { moving = undefined; throw error; });
  }

  async function account() { return (await saved(ACCOUNT_KEY)) ?? null; }

  /** Notes which account the pages use. Tells whether it is another one than before. */
  async function useAccount(next) {
    const before = await account();
    const value = next?.uid ? { uid: next.uid, email: next.email ?? '', scope: next.scope ?? '' } : null;
    if (before?.uid === value?.uid && before?.scope === value?.scope) return false;
    if (value) await backend.set({ [ACCOUNT_KEY]: value });
    else await backend.remove(ACCOUNT_KEY);
    return Boolean(before) || Boolean(value?.scope);
  }

  const useVault = id => backend.set({ [VAULT_KEY]: id });

  /** The page shows the open vault. It stays the one in use after it locks. */
  async function keepOpenVault() {
    const profile = await inUse((await account())?.uid);
    if (profile && profile.header.vaultId === openVaultId()) await useVault(profile.id);
  }

  /**
   * The open vault, or else the one that was used last, or else the newest one of the account. Never another one than the
   * open vault: its key would seal an item into the wrong vault. It is not in the list while its new master password waits.
   */
  async function inUse(uid) {
    await prepare();
    const own = (await (await store()).profiles())
      .filter(item => !item.rotation && (uid ? vaultOwner(item) === `${projectId}:${uid}` : vaultOwner(item)))
      .sort((a, b) => b.created - a.created);
    const openId = openVaultId();
    if (openId) return own.find(item => item.header.vaultId === openId);
    const last = await saved(VAULT_KEY);
    return own.find(item => item.id === last) ?? own[0];
  }

  async function loadVaultCache() {
    const current = await account();
    return snapshotOf(await inUse(current?.uid), current);
  }

  async function snapshotOf(profile, current) {
    if (!profile) return null;
    const database = await store();
    const [records, outbox] = await database.run(['records', 'outbox'], 'readonly', async (rows, entries) =>
      [await ask(rows.getAll(RANGE(profile.id))), await ask(entries.getAll(RANGE(profile.id)))]);
    const { envelope, provider, credentialId, salt } = profile.passkey ?? {};
    const pending = joinOutbox(outbox);
    const rows = records.map(toRow);
    const cloud = vaultOwner(profile);
    return {
      account: { uid: cloud.split(':').pop(), email: current?.email ?? '', cloud, lastSyncAt: profile.lastSyncAt ?? 0 },
      header: profile.header, nameEnvelope: profile.nameEnvelope ?? null, cursor: profile.cursor ?? null, records: rows,
      biometric: provider && envelope ? { vaultId: profile.header.vaultId, credentialId, salt, provider, envelope } : null,
      ...(pending.length && { outbox: pending }),
      ...(!profile.cloud && { localOnly: true }),
      ...(profile.again && { again: true }),
      ...(profile.further && { further: true }), // Where its cloud vault is, for web/src/sync/place.js.
      based: { profile: profile.id, rows: new Map(rows.map(row => [row.id, row])), pending: new Map(pending.map(op => [op.id, op])) },
    };
  }

  /** Writes only what changed since the snapshot was read, and never over a change that a page made meanwhile. */
  async function saveVaultCache(next) {
    const { based } = next;
    if (next.recoveryOnly) return next; // The app itself follows a new master password and keeps the waiting changes.
    if (!based) {
      if (next.header) await install(next);
      return loadVaultCache();
    }
    if (!next.header) return next; // An empty answer of the cloud never deletes a vault from this device.
    const database = await store();
    const pending = new Map((next.outbox ?? []).map(op => [op.id, op]));
    await database.run(['vaults', 'records', 'outbox'], 'readwrite', async (vaults, records, outbox) => {
      const profile = await ask(vaults.get(based.profile));
      if (!profile) throw new VaultUiError('error.missingLocal');
      if (profile.header.vaultId !== next.header.vaultId) throw new VaultUiError('error.cloudMismatch');
      for (const row of next.records) {
        const before = based.rows.get(row.id);
        const op = pending.get(row.id);
        const waiting = based.pending.get(row.id);
        if (sameEnvelope(before?.envelope, row.envelope) && sameFrame(before?.conflict, row.conflict)
          && Boolean(op) === Boolean(waiting) && sameParent(op?.parent, waiting?.parent)) continue;
        const current = await ask(records.get([based.profile, row.id]));
        if (current ? !sameEnvelope(current.envelope, before?.envelope) : before) {
          if (op && !sameEnvelope(op.envelope, waiting?.envelope)) throw new VaultUiError('error.recordChanged');
          continue; // The next sync brings it again.
        }
        const synced = op ? current?.synced ?? (op.parent && !profile.again ? { id: row.id, envelope: op.parent } : undefined)
          : { id: row.id, envelope: row.envelope, updatedAt: row.updatedAt ?? null };
        await ask(records.put({ profile: based.profile, id: row.id, envelope: row.envelope, synced,
          ...(row.conflict && { conflict: { id: row.id, ...row.conflict } }) }));
        await ask(outbox.delete(ONE(based.profile, row.id)));
        if (op) await ask(outbox.add({ profile: based.profile, id: op.id, revision: op.revision, envelope: op.envelope, parent: op.parent }));
      }
      const rotated = !sameHeader(profile.header, next.header);
      await ask(vaults.put({ ...profile, header: next.header, lastSyncAt: next.account?.lastSyncAt ?? profile.lastSyncAt,
        ...(next.cursor && !profile.again && { cursor: next.cursor }),
        ...(!profile.nameEdit && next.nameEnvelope && { nameEnvelope: next.nameEnvelope }),
        ...((rotated || !next.biometric) && { passkey: undefined }) }));
    });
    // Meanwhile a page can have chosen another vault. Whoever saved this one goes on with it.
    return snapshotOf((await database.profiles()).find(item => item.id === based.profile), await account());
  }

  async function install({ account: owner, header, nameEnvelope, cursor, records }) {
    const profile = { id: crypto.randomUUID(), header, created: Date.now(), owner: owner.cloud, cloud: owner.cloud, settings: {},
      lastSyncAt: owner.lastSyncAt, ...(nameEnvelope && { nameEnvelope }), ...(cursor && { cursor }) };
    await (await store()).installCloud(profile, records.map(({ id, envelope, updatedAt }) =>
      ({ id, envelope, synced: { id, envelope, updatedAt } })));
  }

  async function changePasskey(passkey) {
    const profile = await inUse((await account())?.uid);
    if (!profile) throw new VaultUiError('error.missingLocal');
    if (passkey && passkey.vaultId !== profile.header.vaultId) throw new VaultUiError('error.localSyncFormat');
    const { vaultId: _, ...registration } = passkey ?? {};
    await (await store()).updateProfile(profile.id, () => ({ passkey: passkey ? { provider: 'webauthn', ...registration } : undefined }));
    return loadVaultCache();
  }

  return {
    prepare, account, useAccount, useVault, keepOpenVault, loadVaultCache, saveVaultCache,
    profileInUse: async () => inUse((await account())?.uid),
    // Signing out is a step of the pages. It keeps the vaults of the account on this device, as in the app.
    clearVaultCache: async () => {},
    saveBiometricEnrollment: changePasskey,
    clearBiometricEnrollment: () => changePasskey(null),
  };
}
