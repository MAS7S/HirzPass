import { Capacitor, registerPlugin } from '@capacitor/core';
import { isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';
import { sameHeader } from './vault-store.js';

const permission = { mode: 'readwrite' };
const devicePlugin = registerPlugin('HirzDevice');
const isAndroidNative = () => !isTauri() && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

export const isAndroidBackupDirectory = directory => Boolean(
  directory && typeof directory === 'object' && directory.kind === 'android-saf'
  && typeof directory.treeUri === 'string' && directory.treeUri.startsWith('content://'),
);

export const supportsDeviceBackup = () => !isTauri() && Boolean(navigator.locks)
  && (isAndroidNative() || Boolean(window.showDirectoryPicker));

export const backupLock = id => `hirz-device-backup:${id}`;

export async function chooseBackupDirectory(initialUri) {
  if (isAndroidNative()) {
    const result = await devicePlugin.chooseBackupDirectory(initialUri ? { initialUri } : {});
    if (result?.canceled || !result?.directory) {
      throw Object.assign(new Error('Backup folder selection canceled'), { name: 'AbortError' });
    }
    return result.directory;
  }
  const parent = await window.showDirectoryPicker(permission);
  const name = `Hirz-${crypto.randomUUID()}`;
  return parent.getDirectoryHandle(name, { create: true });
}

export async function backupPermission(directory) {
  if (isAndroidBackupDirectory(directory)) {
    if (!isAndroidNative()) return 'prompt';
    const result = await devicePlugin.backupDirectoryPermission({ directory });
    return result?.state ?? 'prompt';
  }
  return directory.queryPermission(permission);
}

export async function requestBackupPermission(directory) {
  if (isAndroidBackupDirectory(directory)) return backupPermission(directory);
  return directory.requestPermission(permission);
}

export async function requestBackupAccess(store, item) {
  const backup = item?.deviceBackup;
  if (!backup) return { state: 'prompt', backup };
  if (!isAndroidBackupDirectory(backup.directory)) {
    const state = await backup.directory.requestPermission(permission);
    return { state, backup };
  }
  if (await backupPermission(backup.directory) === 'granted') {
    return { state: 'granted', backup };
  }
  const nextDirectory = await chooseBackupDirectory(backup.directory.treeUri).catch(error => {
    if (error.name !== 'AbortError') throw new VaultUiError('backup.deviceFailed');
    return null;
  });
  if (!nextDirectory) return { state: 'prompt', backup };
  const next = await store.updateProfile(item.id, () => ({ deviceBackup: { directory: nextDirectory } }));
  return { state: 'granted', backup: next.deviceBackup };
}

export async function releaseBackupDirectory(store, itemId, directory) {
  if (!isAndroidNative() || !isAndroidBackupDirectory(directory)) return;
  const profiles = await store.profiles();
  const stillUsed = profiles.some(row => row.id !== itemId
    && isAndroidBackupDirectory(row.deviceBackup?.directory)
    && row.deviceBackup.directory.treeUri === directory.treeUri);
  if (!stillUsed) {
    await devicePlugin.releaseBackupDirectory({ directory }).catch(() => {});
  }
}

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
    let nextDirectory = backup.directory;
    if (isAndroidBackupDirectory(backup.directory)) {
      try {
        const result = await devicePlugin.writeDeviceBackup({
          directory: backup.directory,
          fileName: `hirz-backup-${slot}.json`,
          encrypted: json,
        });
        if (result?.folderId && result.folderId !== backup.directory.folderId) {
          nextDirectory = { ...backup.directory, folderId: result.folderId };
        }
      } catch (error) {
        if (error?.code === 'PERMISSION_REQUIRED') {
          throw new VaultUiError('backup.devicePermission');
        }
        throw error;
      }
      if (!isCurrent()) return;
    } else {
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
    }
    const next = { ...backup, directory: nextDirectory, fingerprint, slot, savedAt: Date.now() };
    await store.updateProfile(item.id, () => ({ deviceBackup: next }));
    return next;
  });
}
