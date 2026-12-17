import { VaultUiError } from '../../../web/src/errors.js';
import { sameHeader } from '../../../web/src/storage/vault-store.js';
import { initWasm, lockSession, openName, unlockSession, unlockSessionWithPasskey } from './crypto.js';
import { ALLOWED_AUTO_LOCK_MINUTES, DEFAULT_AUTO_LOCK_MINUTES } from './storage.js';

export const AUTO_LOCK_ALARM = 'hirz-autolock';

function defaultAlarms() {
  return {
    async create(name, alarmInfo) {
      if (globalThis.chrome?.alarms?.create) {
        await globalThis.chrome.alarms.create(name, alarmInfo);
      }
    },
    async clear(name) {
      if (globalThis.chrome?.alarms?.clear) {
        await globalThis.chrome.alarms.clear(name);
      }
    },
  };
}

/**
 * Manages the active VaultSession strictly in RAM.
 * Supports configurable chrome.alarms auto-lock and immediate memory zeroization.
 */
export function createSessionManager({
  alarms = defaultAlarms(),
  now = () => Date.now(),
  crypto = { initWasm, unlockSession, unlockSessionWithPasskey, lockSession, openName },
  initialAutoLockMinutes = DEFAULT_AUTO_LOCK_MINUTES,
} = {}) {
  let session = null;
  let unlockedHeader = null;
  let vaultName = '';
  let lastActivityAt = null;
  let lockReason = null;
  let autoLockMinutes = ALLOWED_AUTO_LOCK_MINUTES.includes(initialAutoLockMinutes)
    ? initialAutoLockMinutes
    : DEFAULT_AUTO_LOCK_MINUTES;

  function isUnlocked() {
    return Boolean(session && typeof session.isUnlocked === 'function' && session.isUnlocked());
  }

  function getStatus() {
    const unlocked = isUnlocked();
    return {
      unlocked,
      vaultId: unlocked ? (unlockedHeader?.vaultId ?? null) : null,
      vaultName: unlocked ? vaultName : '',
      lastActivityAt: unlocked ? lastActivityAt : null,
      lockReason: unlocked ? null : lockReason,
      autoLockMinutes,
    };
  }

  function getSession() {
    if (!isUnlocked()) {
      throw new VaultUiError('error.locked');
    }
    return session;
  }

  function getUnlockedHeader() {
    return isUnlocked() && unlockedHeader ? { ...unlockedHeader } : null;
  }

  async function scheduleAutoLock() {
    await alarms.clear(AUTO_LOCK_ALARM);
    await alarms.create(AUTO_LOCK_ALARM, { delayInMinutes: autoLockMinutes });
  }

  async function lock(reason = 'manual') {
    const active = session;
    session = null;
    unlockedHeader = null;
    vaultName = '';
    lastActivityAt = null;
    lockReason = reason;
    crypto.lockSession(active);
    await alarms.clear(AUTO_LOCK_ALARM);
    return getStatus();
  }

  async function activateSession(nextSession, header, nameEnvelope, valid) {
    if (valid && !valid()) {
      crypto.lockSession(nextSession);
      throw new VaultUiError('passkey.canceled');
    }
    let resolvedName = '';
    if (nameEnvelope) {
      try {
        resolvedName = crypto.openName(nextSession, header.vaultId, nameEnvelope);
      } catch {
        resolvedName = '';
      }
    }
    session = nextSession;
    unlockedHeader = { ...header };
    vaultName = resolvedName;
    lastActivityAt = now();
    lockReason = null;
    await scheduleAutoLock();
    return getStatus();
  }

  async function unlock(masterPassword, header, nameEnvelope, valid) {
    await lock('reunlock');
    await crypto.initWasm();
    const nextSession = await crypto.unlockSession(masterPassword, header);
    return activateSession(nextSession, header, nameEnvelope, valid);
  }

  async function unlockWithPasskey(prfSecret, header, envelope, nameEnvelope, valid) {
    await lock('reunlock');
    await crypto.initWasm();
    const nextSession = await crypto.unlockSessionWithPasskey(prfSecret, header, envelope);
    return activateSession(nextSession, header, nameEnvelope, valid);
  }

  async function touchActivity() {
    if (!isUnlocked()) return false;
    lastActivityAt = now();
    await scheduleAutoLock();
    return true;
  }

  async function setAutoLockMinutes(minutes) {
    if (!ALLOWED_AUTO_LOCK_MINUTES.includes(minutes)) {
      throw new VaultUiError('error.inputLength');
    }
    autoLockMinutes = minutes;
    if (isUnlocked()) {
      await scheduleAutoLock();
    }
    return autoLockMinutes;
  }

  async function handleAlarm(alarm) {
    if (alarm?.name !== AUTO_LOCK_ALARM) return false;
    if (isUnlocked()) {
      await lock('timeout');
      return true;
    }
    await alarms.clear(AUTO_LOCK_ALARM);
    return false;
  }

  async function checkHeaderConsistency(serverHeader) {
    if (isUnlocked() && !sameHeader(unlockedHeader, serverHeader)) {
      await lock('header_rotated');
      return false;
    }
    return true;
  }

  return {
    isUnlocked,
    getStatus,
    getSession,
    getUnlockedHeader,
    unlock,
    unlockWithPasskey,
    lock,
    touchActivity,
    setAutoLockMinutes,
    handleAlarm,
    checkHeaderConsistency,
  };
}
