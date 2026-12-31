import { VaultUiError } from '../errors.js';
import { sameEnvelope, sameHeader } from '../storage/vault-store.js';

/** Whether everything up to the time `at` was read already. */
export const reached = (cursor, at) => Boolean(cursor) && (cursor.seconds > at.seconds ||
  (cursor.seconds === at.seconds && cursor.nanoseconds >= at.nanoseconds));

export async function synchronize({ store, remote, user, profile, isCurrent, syncName, progress = () => {} }) {
  if (profile.cloud !== remote.identity(user)) throw new VaultUiError('error.syncAccount');
  const uid = user.uid;
  const { header, nameEnvelope } = await remote.getVault(uid);
  if (!sameHeader(header, profile.header)) throw new VaultUiError('error.cloudMismatch');
  if (isCurrent()) await syncName(nameEnvelope);
  const blocked = new Set();
  const waiting = await store.pending(profile.id);
  for (const [at, op] of waiting.entries()) {
    if (!isCurrent()) return;
    progress(waiting.length - at);
    if (blocked.has(op.id)) continue;
    const frame = await remote.write(uid, profile.header, op);
    if (!isCurrent()) return;
    await store.receive(profile.id, [frame]);
    if (!sameEnvelope(frame.envelope, op.envelope)) blocked.add(op.id);
  }
  progress(0);
  let cursor = profile.cursor;
  for await (const page of remote.pull(uid, cursor)) {
    if (!isCurrent()) return;
    await store.receive(profile.id, page);
    cursor = page.at(-1).updatedAt;
    await store.updateProfile(profile.id, current => reached(current.cursor, cursor) ? {} : { cursor });
  }
}
