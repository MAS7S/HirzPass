export function isWebQuickUnlockGestureBlock(error, { automatic = false, desktop = false, android = false } = {}) {
  return Boolean(
    automatic && !desktop && !android
    && (error?.name === 'NotAllowedError' || error?.name === 'SecurityError'),
  );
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

export function isVaultOwnedBy(item, owner) {
  if (!owner) return true;
  return (item?.owner || item?.cloud) === owner;
}
