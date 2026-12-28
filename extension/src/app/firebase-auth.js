import { GoogleAuthProvider, signInWithCredential } from 'firebase/auth/web-extension';
import { VaultUiError } from '../../../web/src/errors.js';
import { sendBackgroundMessage } from '../popup/rpc.js';

export * from 'firebase/auth/web-extension';

// The browser's own window for Google takes the place of the one that a website opens. No code is loaded from outside.
export const browserPopupRedirectResolver = undefined;
export async function signInWithPopup(auth) {
  const result = await sendBackgroundMessage('hirz:googleToken');
  if (!result.ok) throw new VaultUiError(result.errorKey ?? 'access.googleFailed');
  void sendBackgroundMessage('hirz:googleWaiting', { taken: true });
  return signInWithCredential(auth, GoogleAuthProvider.credential(result.token));
}
// The browser's database is always there. Without it a sign-in lasts as long as the page.
export { inMemoryPersistence as browserLocalPersistence } from 'firebase/auth/web-extension';
