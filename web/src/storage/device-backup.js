import { isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';
import { sameHeader } from './vault-store.js';

const permission = { mode: 'readwrite' };

export const supportsDeviceBackup = () => !isTauri() && Boolean(window.showDirectoryPicker && navigator.locks);
export const backupLock = id => `hirz-device-backup:${id}`;

export async function chooseBackupDirectory() {
  const parent = await window.showDirectoryPicker(permission);
  const name = `Hirz-${crypto.randomUUID()}`;
  return parent.getDirectoryHandle(name, { create: true });
}

export const backupPermission = directory => directory.queryPermission(permission);
export const requestBackupPermission = directory => directory.requestPermission(permission);

export function exportEncryptedSnapshot(worker, records) {
  const snapshot = records.map(({ id, envelope }) => ({ id, envelope }));
  const conflicts = records.filter(row => row.conflict)
    .map(row => ({ id: row.id, envelope: row.conflict.envelope }));
  return worker.call('backup', snapshot, conflicts);
}

export function saveDeviceBackup(store, item, worker, isCurrent) {
  return navigator.locks.request(backupLock(item.id), async () => {
    if (!isCurrent()) return;
    const current = (await store.profiles()).find(row => row.id === item.id);
    const backup = current?.deviceBackup;
    if (!backup || current.rotation || !sameHeader(current.header, item.header) || !isCurrent()) return;
    if (await backupPermission(backup.directory) !== 'granted') {
      throw new VaultUiError('backup.devicePermission');
    }
    const records = await store.list(item.id);
    const fingerprint = JSON.stringify([current.header.ciphertext, records.map(({ id, envelope, conflict }) => [
      id, envelope.nonce, conflict?.envelope.nonce,
    ])]);
    if (backup.fingerprint === fingerprint) return backup;
    const json = await exportEncryptedSnapshot(worker, records);
    if (!isCurrent()) return;

    // Keep the last committed snapshot while replacing the other one.
    const slot = backup.slot === 1 ? 2 : 1;
    const file = await backup.directory.getFileHandle(`hirz-backup-${slot}.json`, { create: true });
    const output = await file.createWritable();
    try {
      await output.write(json);
      if (!isCurrent()) {
        await output.abort();
        return;
      }
      await output.close();
    } catch (error) {
      await output.abort().catch(() => {});
      throw error;
    }
    const next = { ...backup, fingerprint, slot, savedAt: Date.now() };
    await store.updateProfile(item.id, () => ({ deviceBackup: next }));
    return next;
  });
}
