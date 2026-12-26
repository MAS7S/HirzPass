import { Capacitor, registerPlugin } from '@capacitor/core';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { VaultUiError } from '../errors.js';
import { sameHeader } from './vault-store.js';

const permission = { mode: 'readwrite' };
const devicePlugin = registerPlugin('HirzDevice');
const isAndroidNative = () => !isTauri() && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
const mapNativeBackupError = (error, fallback = 'backup.deviceFailed') => (
  typeof error === 'string' && (error.startsWith('backup.') || error.startsWith('error.'))
    ? new VaultUiError(error)
    : error instanceof Error ? error : new VaultUiError(fallback)
);

export const isAndroidBackupDirectory = directory => Boolean(
  directory && typeof directory === 'object' && directory.kind === 'android-saf'
  && typeof directory.treeUri === 'string' && directory.treeUri.startsWith('content://'),
);

export const isWindowsBackupDirectory = directory => Boolean(
  directory && typeof directory === 'object' && directory.kind === 'windows-dir'
  && typeof directory.path === 'string' && directory.path.length > 0,
);

export const supportsDeviceBackup = () => Boolean(navigator.locks)
  && (isTauri() || isAndroidNative() || Boolean(window.showDirectoryPicker));

export const backupLock = id => `hirz-device-backup:${id}`;

export async function chooseBackupDirectory(options = {}) {
  if (isTauri()) {
    const parameters = {};
    if (typeof options.initialPath === 'string' && options.initialPath.length > 0) {
      parameters.initialPath = options.initialPath;
    }
    if (typeof options.createSubfolder === 'boolean') {
      parameters.createSubfolder = options.createSubfolder;
    }
    const result = await invoke('choose_backup_directory', parameters).catch(error => {
      throw mapNativeBackupError(error);
    });
    if (result?.canceled || !result?.directory) {
      throw Object.assign(new Error('Backup folder selection canceled'), { name: 'AbortError' });
    }
    return result.directory;
  }
  if (isAndroidNative()) {
    const result = await devicePlugin.chooseBackupDirectory();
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
  if (isWindowsBackupDirectory(directory)) {
    if (!isTauri()) return 'prompt';
    const result = await invoke('backup_directory_permission', { directory });
    return result?.state ?? 'prompt';
  }
  if (isAndroidBackupDirectory(directory)) {
    if (!isAndroidNative()) return 'prompt';
    const result = await devicePlugin.backupDirectoryPermission({ directory });
    return result?.state ?? 'prompt';
  }
  return typeof directory?.queryPermission === 'function' ? directory.queryPermission(permission) : 'prompt';
}

export async function requestBackupPermission(directory, onDirectory) {
  if (isWindowsBackupDirectory(directory)) {
    if (!isTauri()) return 'prompt';
    if (await backupPermission(directory) === 'granted') return 'granted';
    try {
      const selected = await chooseBackupDirectory({
        initialPath: directory.path,
        createSubfolder: false,
      });
      if (selected?.path && selected.path !== directory.path && typeof onDirectory === 'function') {
        await onDirectory(selected);
      }
      return backupPermission(selected);
    } catch (error) {
      if (error?.name === 'AbortError') return 'prompt';
      throw error instanceof VaultUiError ? error : new VaultUiError('backup.deviceFailed');
    }
  }
  if (!isAndroidBackupDirectory(directory)) {
    return typeof directory?.requestPermission === 'function' ? directory.requestPermission(permission) : 'prompt';
  }
  if (await backupPermission(directory) === 'granted') return 'granted';
  if (!isAndroidNative()) return 'prompt';
  try {
    const result = await devicePlugin.chooseBackupDirectory({
      initialUri: directory.treeUri,
      createSubfolder: false,
    });
    if (result?.canceled || !result?.directory) return 'prompt';
    return backupPermission(directory);
  } catch (error) {
    if (error?.name === 'AbortError') return 'prompt';
    throw new VaultUiError('backup.deviceFailed');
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
    if (!backup || backup.off || current.rotation || !sameHeader(current.header, item.header) || !isCurrent()) return;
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
    if (isWindowsBackupDirectory(backup.directory)) {
      if (!isTauri()) throw new VaultUiError('backup.devicePermission');
      await invoke('write_device_backup', {
        directory: backup.directory,
        fileName: `hirz-backup-${slot}.json`,
        encrypted: json,
      }).catch(error => {
        throw mapNativeBackupError(error);
      });
      if (!isCurrent()) return;
    } else if (isAndroidBackupDirectory(backup.directory)) {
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
    await store.updateProfile(item.id, () => ({ deviceBackup: next, lastBackupAt: next.savedAt }));
    return next;
  });
}
