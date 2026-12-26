import { isTauri } from '@tauri-apps/api/core';
import { firebaseOptions, useEmulators } from './config.js';
import { firebaseConnection } from './sync/firebase.js';
import { isAnySignedIn, settingName } from './accounts.js';
import { dropAutofillSnapshot } from './autofill-snapshot.js';
import { bindEyes, hidePasswords } from './eye-field.js';
import { applyLanguage, loadLanguage } from './i18n.js';
import { bindBackControls } from './navigation.js';
import { bindPressEffect } from './press-effect.js';
import { bindSignIn, keepSignIn } from './sign-in.js';

const desktop = isTauri();
const backLink = document.getElementById('sign-in-back');
backLink.hidden = !isAnySignedIn(); // Without a signed-in account there is nothing to go back to.
backLink.onclick = event => {
  // Return to the page before this one when it is the app, instead of adding a second copy of it.
  const entries = window.navigation?.entries() ?? [];
  if (entries[window.navigation?.currentEntry?.index - 1]?.url?.split('#')[0] !== backLink.href) return;
  event.preventDefault();
  history.back();
};
bindBackControls(() => { if (!backLink.hidden) backLink.click(); return !backLink.hidden; });
bindPressEffect();
loadLanguage();
applyLanguage();
bindEyes();
hidePasswords(document);
const mode = localStorage.getItem(settingName('theme'));
const system = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
document.documentElement.dataset.theme = ['light', 'dark'].includes(mode) ? mode : system;
if (document.documentElement.dataset.theme === 'light') { // The bars of the phone around an installed web app.
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--system-bars').trim();
}

const google = document.getElementById('google-sign-in');
const form = document.getElementById('email-sign-in');
// The app sends its own "Continue with Google" here, because only this page may open the window of Google.
let onlyGoogle = false;
try {
  onlyGoogle = sessionStorage.getItem('hirz.google-sign-in') === '1';
  sessionStorage.removeItem('hirz.google-sign-in');
} catch { /* The page then offers both ways. */ }
form.hidden = onlyGoogle;
for (const type of ['submit', 'reset']) form.addEventListener(type, () => hidePasswords(form));

if (firebaseOptions) {
  bindSignIn({
    desktop,
    connect: () => firebaseConnection(firebaseOptions, useEmulators, { temporary: true }),
    askingForCode: asking => {
      google.hidden = asking;
      form.hidden = asking || onlyGoogle;
    },
    signedIn: async (connection, user, isCurrent) => {
      if (await keepSignIn(connection, user, isCurrent, dropAutofillSnapshot)) location.replace('./');
    },
  });
  if (onlyGoogle) google.focus();
}
