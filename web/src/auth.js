import { invoke, isTauri } from '@tauri-apps/api/core';
import { firebaseOptions, useEmulators } from './config.js';
import { firebaseConnection } from './sync/firebase.js';
import { credentialFeedback, requestPasswordReset, secondStepFeedback } from './auth-feedback.js';
import { applyLanguage, loadLanguage, t } from './i18n.js';
import { bindBackControls } from './navigation.js';
import { bindPressEffect } from './press-effect.js';

const desktop = isTauri();
const backLink = document.querySelector('[data-i18n="access.back"]');
backLink.onclick = event => {
  // Return to the page before this one when it is the app, instead of adding a second copy of it.
  const entries = window.navigation?.entries() ?? [];
  if (entries[window.navigation?.currentEntry?.index - 1]?.url?.split('#')[0] !== backLink.href) return;
  event.preventDefault();
  history.back();
};
bindBackControls(() => { backLink.click(); return true; });
bindPressEffect();
loadLanguage();
applyLanguage();
const mode = localStorage.getItem('hirz-theme');
const system = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
document.documentElement.dataset.theme = ['light', 'dark'].includes(mode) ? mode : system;

const google = document.getElementById('google-sign-in');
const form = document.getElementById('email-sign-in');
const feedback = document.getElementById('auth-error');
const secondStep = document.getElementById('second-step');
const buttons = [google, ...form.querySelectorAll('button')];

function setBusy(busy) {
  for (const button of buttons) button.disabled = busy;
}

function report(key) {
  feedback.textContent = key ? t(key) : '';
}

// Shows the code form in place of the sign-in form until the code is accepted or the user cancels.
function askForCode(finish) {
  google.hidden = form.hidden = true;
  secondStep.hidden = false;
  report();
  secondStep.elements.code.focus();
  return new Promise((resolve, reject) => {
    document.getElementById('second-step-cancel').onclick = () => reject({ code: 'canceled' });
    secondStep.onsubmit = async event => {
      event.preventDefault();
      const submit = secondStep.querySelector('[type=submit]');
      const code = secondStep.elements.code.value;
      secondStep.reset();
      report();
      submit.disabled = true;
      try {
        resolve(await finish(code));
      } catch (error) {
        const key = secondStepFeedback(error.code);
        if (!key || key === 'mfa.expired') return reject(error);
        report(key);
        secondStep.elements.code.focus();
      } finally {
        submit.disabled = false;
      }
    };
  }).finally(() => {
    secondStep.reset();
    google.hidden = form.hidden = false;
    secondStep.hidden = true;
  });
}

const emailErrors = {
  'auth/email-already-in-use': 'access.registrationPending',
  'auth/weak-password': 'error.weakSyncPassword',
  'auth/invalid-email': 'error.emailInvalid',
  'auth/operation-not-allowed': 'access.emailUnavailable',
};

if (firebaseOptions) {
  const connection = firebaseConnection(firebaseOptions, useEmulators);
  const signIn = async attempt => {
    try {
      return await attempt();
    } catch (error) {
      const finish = connection.secondStep(error);
      if (!finish) throw error;
      return askForCode(finish);
    }
  };
  setBusy(false);
  google.onclick = async () => {
    report(desktop ? 'access.windowsGoogleWaiting' : '');
    setBusy(true);
    try {
      if (desktop) {
        const idToken = await invoke('sign_in_google');
        await signIn(() => connection.signInWithGoogleToken(idToken));
      } else {
        await signIn(connection.signIn);
      }
      location.replace('./');
    } catch (error) {
      if (error.code === 'canceled') {
        report();
      } else if (secondStepFeedback(error.code) === 'mfa.expired') {
        report('mfa.expired');
      } else if (desktop && typeof error === 'string' && error.startsWith('access.windowsGoogle')) {
        report(error);
      } else if (desktop && ['auth/invalid-credential', 'auth/invalid-idp-response'].includes(error.code)) {
        report('access.windowsGoogleRejected');
      } else {
        report(error.code === 'auth/operation-not-allowed' ? 'access.googleUnavailable' : 'access.googleFailed');
      }
    } finally {
      setBusy(false);
    }
  };

  form.onsubmit = async event => {
    event.preventDefault();
    const action = event.submitter?.value ?? 'login';
    const email = form.elements.email;
    if (!email.reportValidity()) return;
    const password = form.elements.password;
    const secret = password.value;
    password.value = '';
    report();
    setBusy(true);
    try {
      if (action === 'reset') {
        report(await requestPasswordReset(() => connection.resetPassword(email.value.trim())));
        return;
      }
      const { user } = await (action === 'register'
        ? connection.register(email.value.trim(), secret)
        : signIn(() => connection.signInWithPassword(email.value.trim(), secret)));
      if (!user.emailVerified) {
        try {
          await connection.verifyEmail(user);
          report(action === 'register' ? 'access.registrationPending' : 'access.verificationSent');
        } finally {
          await connection.signOut();
        }
        return;
      }
      location.replace('./');
    } catch (error) {
      if (error.code === 'canceled') return report();
      const expired = secondStepFeedback(error.code) === 'mfa.expired' ? 'mfa.expired' : undefined;
      report(expired ?? credentialFeedback(error.code) ?? emailErrors[error.code] ?? 'access.emailFailed');
    } finally {
      setBusy(false);
    }
  };
}
