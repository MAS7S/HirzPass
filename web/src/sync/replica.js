import { VaultUiError } from '../errors.js';
import { sameEnvelope, sameHeader } from '../storage/vault-store.js';

export async function synchronize({ store, remote, user, profile, isCurrent, syncName }) {
  if (profile.cloud !== remote.identity(user)) throw new VaultUiError('error.syncAccount');
  const uid = user.uid;
  const { header, nameEnvelope } = await remote.getVault(uid);
  if (!sameHeader(header, profile.header)) throw new VaultUiError('error.cloudMismatch');
  if (isCurrent()) await syncName(nameEnvelope);
  const blocked = new Set();
  for (const op of await store.pending(profile.id)) {
    if (!isCurrent()) return;
    if (blocked.has(op.id)) continue;
    const frame = await remote.write(uid, profile.header, op);
    if (!isCurrent()) return;
    await store.receive(profile.id, [frame]);
    if (!sameEnvelope(frame.envelope, op.envelope)) blocked.add(op.id);
  }
  let cursor = profile.cursor;
  for await (const page of remote.pull(uid, cursor)) {
    if (!isCurrent()) return;
    await store.receive(profile.id, page);
    cursor = page.at(-1).updatedAt;
    await store.updateProfile(profile.id, current => {
      const saved = current.cursor;
      if (saved && (saved.seconds > cursor.seconds ||
          (saved.seconds === cursor.seconds && saved.nanoseconds >= cursor.nanoseconds))) return {};
      return { cursor };
    });
  }
}
