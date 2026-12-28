import { VaultUiError } from '../../../web/src/errors.js';
import { sameHeader } from '../../../web/src/storage/vault-store.js';
import { initWasm, lockSession, openName, unlockSession, unlockSessionWithPasskey } from './crypto.js';
import { ALLOWED_AUTO_LOCK_MINUTES, DEFAULT_AUTO_LOCK_MINUTES } from './storage.js';
import { SESSION_CHANGED } from '../popup/rpc.js';

export const AUTO_LOCK_ALARM = 'hirz-autolock';
const KEEP_AWAKE_MS = 20_000;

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
 * The browser stops an idle extension worker after 30 seconds, and the open vault would be lost with it long
 * before the auto-lock time. Any extension API call restarts that wait. This runs only while the vault is open,
 * so the keys never have to leave the memory of the worker.
 */
function defaultKeepAwake() {
  if (!globalThis.chrome?.runtime?.getPlatformInfo) return () => {};
  const timer = setInterval(() => void chrome.runtime.getPlatformInfo(), KEEP_AWAKE_MS);
  return () => clearInterval(timer);
}

/** Tells the open popup and full view to ask for the state again. The message itself says nothing about it. */
function defaultAnnounce() {
  globalThis.chrome?.runtime?.sendMessage?.({ action: SESSION_CHANGED })?.catch?.(() => {});
}

/**
 * Manages the active VaultSession strictly in RAM.
 * Supports configurable chrome.alarms auto-lock and immediate memory zeroization.
 * Every page of the extension shares this one session, so they lock and unlock together.
 */
export function createSessionManager({
  alarms = defaultAlarms(),
  now = () => Date.now(),
  crypto = { initWasm, unlockSession, unlockSessionWithPasskey, lockSession, openName },
  initialAutoLockMinutes = DEFAULT_AUTO_LOCK_MINUTES,
  keepAwake = defaultKeepAwake,
  announce = defaultAnnounce,
} = {}) {
  let session = null;
  let letSleep = null;
  let unlockedHeader = null;
  let vaultName = '';
  let lastActivityAt = null;
  let lockReason = null;
  let locked = () => {};
  let autoLockMinutes = ALLOWED_AUTO_LOCK_MINUTES.includes(initialAutoLockMinutes)
    ? initialAutoLockMinutes
    : DEFAULT_AUTO_LOCK_MINUTES;

  function isOpen() {
    return Boolean(session && typeof session.isUnlocked === 'function' && session.isUnlocked());
  }

  // The alarm can be late, for example right after the computer wakes up. The time still counts.
  function isUnlocked() {
    return isOpen() && now() - lastActivityAt < autoLockMinutes * 60_000;
  }

  function getStatus() {
    const unlocked = isUnlocked();
    return {
      unlocked,
      vaultId: unlocked ? (unlockedHeader?.vaultId ?? null) : null,
      vaultName: unlocked ? vaultName : '',
      lastActivityAt: unlocked ? lastActivityAt : null,
      lockReason: unlocked ? null : (isOpen() ? 'timeout' : lockReason),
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
    const wasOpen = isOpen();
    session = null;
    unlockedHeader = null;
    vaultName = '';
    lastActivityAt = null;
    lockReason = reason;
    crypto.lockSession(active);
    locked();
    letSleep?.();
    letSleep = null;
    if (wasOpen) announce();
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
    letSleep ??= keepAwake();
    await scheduleAutoLock();
    announce();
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
    // A longer time must not bring back a session whose time already ran out.
    if (isOpen() && !isUnlocked()) await lock('timeout');
    autoLockMinutes = minutes;
    await touchActivity();
    return autoLockMinutes;
  }

  async function handleAlarm(alarm) {
    if (alarm?.name !== AUTO_LOCK_ALARM) return false;
    if (isOpen()) {
      await lock('timeout');
      return true;
    }
    await alarms.clear(AUTO_LOCK_ALARM);
    announce(); // A page may still show a vault whose worker the browser ended.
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
    /** Whatever else belongs to the open vault is forgotten together with it. */
    onLock(handler) { locked = handler; },
    isUnlocked,
    getStatus,
    getSession,
    getUnlockedHeader,
    unlock,
    unlockWithPasskey,
    lock,
    announce,
    touchActivity,
    setAutoLockMinutes,
    handleAlarm,
    checkHeaderConsistency,
  };
}
