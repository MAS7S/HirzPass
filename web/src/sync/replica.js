import { VaultUiError } from '../errors.js';
import { sameEnvelope, sameHeader } from '../storage/vault-store.js';
import { vaultPlace } from './place.js';

/** Whether everything up to the time `at` was read already. */
export const reached = (cursor, at) => Boolean(cursor) && (cursor.seconds > at.seconds ||
  (cursor.seconds === at.seconds && cursor.nanoseconds >= at.nanoseconds));

/** Uploads the waiting changes of a vault, which needs no key, and reads nothing else. Tells whether it got to the end. */
export async function uploadWaiting({ store, remote, user, profile, isCurrent, progress = () => {} }) {
  if (profile.cloud !== remote.identity(user)) throw new VaultUiError('error.syncAccount');
  const place = vaultPlace(user.uid, profile);
  const blocked = new Set();
  const waiting = await store.pending(profile.id);
  for (const [at, op] of waiting.entries()) {
    if (!isCurrent()) return false;
    progress(waiting.length - at);
    if (blocked.has(op.id)) continue;
    const frame = await remote.write(place, profile.header, op);
    if (!isCurrent()) return false;
    await store.receive(profile.id, [frame]);
    if (!sameEnvelope(frame.envelope, op.envelope)) blocked.add(op.id);
  }
  progress(0);
  return true;
}

export async function synchronize({ store, remote, user, profile, isCurrent, syncName, reseal, progress = () => {} }) {
  if (profile.cloud !== remote.identity(user)) throw new VaultUiError('error.syncAccount');
  const place = vaultPlace(user.uid, profile);
  const { header, nameEnvelope, created } = await remote.getVault(place);
  if (!sameHeader(header, profile.header)) throw new VaultUiError('error.cloudMismatch');
  if (isCurrent()) await syncName(nameEnvelope);
  if (!isCurrent()) return;
  if (created && created !== profile.cloudSince) profile = await store.followCloud(profile.id, created);
  if (!profile.again && !await uploadWaiting({ store, remote, user, profile, isCurrent, progress })) return;
  let cursor = profile.cursor;
  for await (const page of remote.pull(place, cursor)) {
    if (!isCurrent()) return;
    await store.receive(profile.id, page);
    cursor = page.at(-1).updatedAt;
    await store.updateProfile(profile.id, current => reached(current.cursor, cursor) ? {} : { cursor });
  }
  if (!profile.again || !isCurrent()) return;
  const missing = await store.notInCloud(profile.id);
  const sealed = missing.length ? await reseal(missing) : [];
  if (!isCurrent()) return;
  await store.sendAgain(profile.id, missing, sealed);
  await uploadWaiting({ store, remote, user, profile, isCurrent, progress });
}
