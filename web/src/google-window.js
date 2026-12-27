import { invoke } from '@tauri-apps/api/core';
import { language } from './i18n.js';

let newest = 0;
let open = 0;
/** While Google's window is open, the user is in the browser because the app sent them there. */
export const googleWindowOpen = () => open > 0;

/**
 * Google sign-in of the Windows app. `use` checks the token, and `accepted` tells whether the account may use the app. The
 * browser page waits for both, and only a sign-in that worked and is still the current one closes the page and brings the
 * app back to the front.
 */
export async function withGoogleWindow(use, isCurrent = () => true, accepted = async () => true) {
  const mine = ++newest;
  open++;
  const token = await invoke('sign_in_google', { arabic: language() === 'ar' }).finally(() => { open--; });
  let signedIn = false;
  try {
    if (!isCurrent()) throw 'access.windowsGoogleCanceled';
    const result = await use(token);
    signedIn = await accepted(result).catch(() => false) && isCurrent();
    return result;
  } catch (error) {
    // Google and Firebase accepted the account. The code of the second step is typed in the app.
    signedIn = isCurrent() && error?.code === 'auth/multi-factor-auth-required';
    throw error;
  } finally {
    // A newer sign-in has already answered the page of this one.
    if (mine === newest) await invoke('finish_google_sign_in', { signedIn }).catch(() => {});
  }
}
