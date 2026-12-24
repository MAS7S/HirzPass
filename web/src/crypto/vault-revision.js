import { sameEnvelope, sameHeader } from '../storage/vault-store.js';

export function sameUnlockState(a, b) {
  return sameHeader(a?.header, b?.header) && !a.rotation && !b.rotation &&
    (a.recovery === b.recovery || sameEnvelope(a.recovery, b.recovery));
}

// Version 1 wrappers belong to the original 64-character codes, which never leave their device.
export const hasOldRecoveryCode = profile => profile?.recovery?.version === 1;

// A synced vault has one recovery code, so every device follows the wrapper stored with the cloud header.
// recoveryNotice records why the user must be asked for a new code: "lost" when a known wrapper is gone or
// was swapped, "missing" when the vault never had one here, and "used" after a recovery.
export function remoteVaultPatch(profile, { header, recovery }, cloud) {
  if (!profile || profile.cloud !== cloud || profile.rotation ||
      !header || profile.header.vaultId !== header.vaultId) return {};
  const rotated = !sameHeader(profile.header, header);
  const { recovery: known, recoveryNotice: notice, shownCode } = profile;
  // The server answers whether an interrupted save turned the shown code on.
  const settled = shownCode?.state === 'saving' && shownCode.nonce !== recovery?.nonce
    ? { shownCode: { ...shownCode, state: 'shown' } } : {};
  // An old code created after the last change stays until the user replaces it.
  if (!rotated && hasOldRecoveryCode(profile)) return settled;
  const same = sameEnvelope(known, recovery);
  // The wrapper only ever changes together with the header.
  const valid = recovery && (rotated || !known || same);
  const next = valid ? { recovery, recoveryNotice: same && notice === 'used' ? notice : undefined }
    : { recovery: rotated ? undefined : known, recoveryNotice: known || notice === 'lost' ? 'lost' : notice ?? 'missing' };
  if (rotated) return { header, passkey: undefined, ...next, ...settled };
  return (same || next.recovery === known) && next.recoveryNotice === notice ? settled : { ...next, ...settled };
}

// shownCode remembers the last code on screen by its wrapper's nonce, never the code itself:
// "shown" until the user confirms it, "saving" while the server may have it, "told" once the user knows it is off.
export function shownCodeStatus(profile) {
  const shown = profile?.shownCode;
  if (!shown) return undefined;
  if (profile.recovery?.nonce === shown.nonce) return 'active';
  if (shown.state === 'told') return undefined;
  return shown.state === 'saving' && profile.cloud ? 'unsure' : 'inactive';
}

// Changing the password keeps the recovery code. A new code arrives together with its header.
export function completedRotationPatch(rotation, recovery) {
  return {
    header: rotation, rotation: undefined, resetRecovery: undefined, passkey: undefined,
    ...(recovery && { recovery, recoveryNotice: undefined, shownCode: undefined }),
  };
}

export function needsNewRecoveryCode(profile) {
  return hasOldRecoveryCode(profile) || profile?.recoveryNotice === 'used' ||
    Boolean(profile?.cloud) && ['lost', 'missing'].includes(profile.recoveryNotice);
}

export function isRecoveryHeaderCurrent(profile, header) {
  return !profile.rotation && sameHeader(profile.header, header);
}
