import { Capacitor } from '@capacitor/core';
import { isTauri } from '@tauri-apps/api/core';
import { firebaseOptions, useEmulators } from './config.js';
import { firebaseConnection } from './sync/firebase.js';
import { isAnySignedIn, settingName, takeNote } from './accounts.js';
import { dropAutofillSnapshot } from './autofill-snapshot.js';
import { bindEyes, hidePasswords } from './eye-field.js';
import { applyLanguage, loadLanguage, t } from './i18n.js';
import { bindBackControls } from './navigation.js';
import { bindPressEffect } from './press-effect.js';
import { bindSignIn, keepSignIn } from './sign-in.js';
import { startPhoneScroll } from './phone-scroll.js';
import { followWide, placeSubmit } from './wide-layout.js';
import { createWindowFrame } from './window-frame.js';

const desktop = isTauri();
const backLink = document.getElementById('sign-in-back');
let asking = false; // For the code of the second step. Back then leads to the sign-in form.
let signIn;
const showBack = () => { backLink.hidden = !asking && !isAnySignedIn(); }; // Without a signed-in account there is nothing to go back to.
showBack();
backLink.onclick = event => {
  if (asking) {
    event.preventDefault();
    return signIn.cancel();
  }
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
const emailForm = document.getElementById('email-sign-in');
const windowFrame = createWindowFrame(desktop);
startPhoneScroll();
followWide(Capacitor.getPlatform() !== 'android', wide => {
  windowFrame.apply(wide);
  placeSubmit(emailForm.querySelector('.lock-submit'), emailForm.elements.password.closest('.eye-field'), emailForm.querySelector('.auth-end'), wide);
});
const mode = localStorage.getItem(settingName('theme'));
const system = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
document.documentElement.dataset.theme = ['light', 'dark'].includes(mode) ? mode : system;
if (document.documentElement.dataset.theme === 'light') { // The bars of the phone around an installed web app.
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--system-bars').trim();
}

const google = document.getElementById('google-sign-in');
const form = document.getElementById('email-sign-in');
// The app sends its own "Continue with Google" here, because only this page may open the window of Google.
const onlyGoogle = takeNote('hirz.google-sign-in') === '1';
form.hidden = onlyGoogle;

if (firebaseOptions) {
  signIn = bindSignIn({
    desktop,
    connect: () => firebaseConnection(firebaseOptions, useEmulators, { temporary: true }),
    askingForCode: now => {
      asking = now;
      google.hidden = asking;
      form.hidden = asking || onlyGoogle;
      const title = document.getElementById('lock-title');
      title.dataset.i18n = asking ? 'sync.signIn' : 'access.googleTitle';
      title.textContent = t(title.dataset.i18n);
      document.getElementById('lock-caption').hidden = asking;
      showBack();
    },
    signedIn: async (connection, user, isCurrent) => {
      if (!await keepSignIn(connection, user, isCurrent, dropAutofillSnapshot)) return false;
      location.replace('./');
      return true;
    },
  });
  const note = takeNote('hirz.sign-in-note'); // Why the app sent the user here.
  if (note) signIn.report(note);
  if (onlyGoogle) google.focus();
}
