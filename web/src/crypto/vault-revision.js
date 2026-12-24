import { sameEnvelope, sameHeader } from '../storage/vault-store.js';

export function sameUnlockState(a, b) {
  return sameHeader(a?.header, b?.header) && !a.rotation && !b.rotation &&
    (a.recovery === b.recovery || sameEnvelope(a.recovery, b.recovery));
}

export function rotatedHeaderPatch(profile, header, cloud) {
  if (!profile || profile.cloud !== cloud || profile.rotation ||
      !header || profile.header.vaultId !== header.vaultId || sameHeader(profile.header, header)) return {};
  return { header, recovery: undefined, pendingRecovery: undefined, passkey: undefined };
}

// The recovery wrapper does not depend on the header, so the old code stays until a new one replaces it.
export function completedRotationPatch(rotation, recovery) {
  return { header: rotation, rotation: undefined, resetRecovery: undefined, passkey: undefined, ...(recovery && { recovery }) };
}

// Version 1 wrappers belong to the original 64-character codes.
export const hasOldRecoveryCode = profile => profile?.recovery?.version === 1;

// Until the user confirms the replacement, both codes work and each opens its own wrapper.
export function recoveryWrapper(profile, code) {
  const old = code.replace(/[\s-]/g, '').length === 64;
  return old ? profile.recovery : profile.pendingRecovery ?? profile.recovery;
}

// Dropping the old wrapper and queueing the new header together lets sync clear other devices too.
export function retiredRecoveryPatch(profile, rotation) {
  return { recovery: profile.pendingRecovery, pendingRecovery: undefined, ...(rotation && { rotation }) };
}

export function isRecoveryHeaderCurrent(profile, header) {
  return !profile.rotation && sameHeader(profile.header, header);
}
