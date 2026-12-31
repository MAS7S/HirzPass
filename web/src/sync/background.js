import { Capacitor, registerPlugin } from '@capacitor/core';

// The Android app can upload waiting changes while this page does not run (CloudPush.kt), and needs the sign-in for that.
// Every other platform has no such part.

const plugin = registerPlugin('HirzSync');
const android = () => Capacitor.getPlatform() === 'android';
let kept;
/** Accounts that logged out on this page. An answer of the server that was on its way must not bring them back. */
const ended = new Set();

/** Gives the app the sign-in of the current account. Only for one that the server has just approved. */
export async function keepBackgroundSync(project, { uid, refreshToken }) {
  const next = `${uid} ${refreshToken}`;
  if (!android() || kept === next || ended.has(uid)) return;
  kept = next;
  try {
    await plugin.keep({ project, uid, refreshToken });
  } catch {
    if (kept === next) kept = undefined; // The next check of the account tries again.
  }
}

/** Takes it away when this account logs out, and fails when the app still has it. Signing in again opens a new page. */
export async function endBackgroundSync(uid) {
  if (!android()) return;
  kept = undefined;
  ended.add(uid);
  try {
    await plugin.forget({ uid });
  } catch (error) {
    ended.delete(uid); // It stays signed in.
    throw error;
  }
}
