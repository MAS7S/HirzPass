import { sameEnvelope, sameHeader } from '../storage/vault-store.js';

export function sameUnlockState(a, b) {
  return sameHeader(a?.header, b?.header) && !a.rotation && !b.rotation &&
    (a.recovery === b.recovery || sameEnvelope(a.recovery, b.recovery));
}

export function rotatedHeaderPatch(profile, header, cloud) {
  if (!profile || profile.cloud !== cloud || profile.rotation ||
      !header || profile.header.vaultId !== header.vaultId || sameHeader(profile.header, header)) return {};
  return { header, recovery: undefined, passkey: undefined };
}

// The recovery wrapper does not depend on the header, so the old code stays until a new one replaces it.
export function completedRotationPatch(rotation, recovery) {
  return { header: rotation, rotation: undefined, resetRecovery: undefined, passkey: undefined, ...(recovery && { recovery }) };
}

export function isRecoveryHeaderCurrent(profile, header) {
  return !profile.rotation && sameHeader(profile.header, header);
}
