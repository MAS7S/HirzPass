/**
 * The message for a device prompt that ended without unlocking, or undefined when it only timed out or was
 * closed. The unlock screen then stays as it is, with its button to open the prompt again.
 */
export function quickUnlockError(error, { automatic = false, desktop = false, android = false } = {}) {
  if (desktop) {
    if (error?.key === 'passkey.windowsCanceled') return undefined;
  } else if (android) {
    if (error?.code === 'closed') return undefined;
    if (error?.code === 'lockout') return 'passkey.lockout';
  } else if (error?.name === 'NotAllowedError' || (automatic && error?.name === 'SecurityError')) {
    // Browsers report a timeout, a closed prompt and a missing click in the same way.
    return undefined;
  }
  return error?.key ?? 'passkey.failed';
}

export function shouldAutoQuickUnlock({
  hidden = false,
  automaticUnlock = false,
  passkeyRequest = null,
  desktop = false,
  windowsSessionLocked = false,
  session = null,
  usable = false,
  buttonHidden = false,
} = {}) {
  if (hidden || !automaticUnlock || passkeyRequest || session || !usable || buttonHidden) return false;
  if (desktop && windowsSessionLocked) return false;
  return true;
}

/** The account a vault belongs to, or nothing when the owner is unknown. Then it belongs to nobody. */
export const vaultOwner = item => item?.owner || item?.cloud || item?.linking || '';

export function isVaultOwnedBy(item, owner) {
  if (!owner) return true;
  return vaultOwner(item) === owner;
}

export function findAutoQuickUnlockCandidate(items = [], {
  supportsPasskeys = false,
  desktop = false,
  windowsSessionLocked = false,
  owner,
  isUsable = () => false,
} = {}) {
  if (!Array.isArray(items) || !supportsPasskeys || (desktop && windowsSessionLocked)) return undefined;
  return [...items]
    .sort((a, b) => (b?.created ?? 0) - (a?.created ?? 0))
    .find(item => Boolean(item && !item.rotation && isVaultOwnedBy(item, owner) && isUsable(item.passkey)));
}

export function hasAutoQuickUnlockCandidate(items = [], options = {}) {
  return Boolean(findAutoQuickUnlockCandidate(items, options));
}

export function shouldKeepSplashOnHidden({
  hidden = false,
  automaticUnlock = false,
  blocked = false,
  desktop = false,
  windowsSessionLocked = false,
  session = null,
  supportsPasskeys = false,
  usable = false,
  buttonHidden = false,
} = {}) {
  if (desktop && windowsSessionLocked) return false;
  return Boolean(hidden && automaticUnlock && !blocked && !session && supportsPasskeys && usable && !buttonHidden);
}

/**
 * Waits for an answer of the device, but only until the signal stops it. Something else can hold the request, such as
 * another password manager, and may ignore the signal. An answer that still comes goes to `discard` and nowhere else.
 */
export function untilStopped(signal, answer, discard = () => {}) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException('Stopped', 'AbortError'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    answer.then(value => {
      if (signal.aborted) return discard(value);
      signal.removeEventListener('abort', stop);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
  });
}
