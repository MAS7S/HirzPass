import { activateAccount, activeAccount, leaveNote, noteApproval, noteRefusal, savedAccount, scopeForSignIn, withAccountsLock } from './accounts.js';
import { credentialFeedback, googleFeedback, requestPasswordReset, secondStepFeedback } from './auth-feedback.js';
import { firebaseOptions } from './config.js';
import { VaultUiError } from './errors.js';
import { withGoogleWindow } from './google-window.js';
import { t } from './i18n.js';
import { endSession } from './sync/sessions.js';

const emailErrors = {
  'auth/email-already-in-use': 'access.registrationPending',
  'auth/weak-password': 'error.weakSyncPassword',
  'auth/invalid-email': 'error.emailInvalid',
  'auth/operation-not-allowed': 'access.emailUnavailable',
};

/**
 * Saves the user of a temporary connection on this device as the current account, only when it is approved. `leave` ends the use of the
 * account before it, for example its autofill, and runs before the new one counts as the current one.
 */
export async function keepSignIn(connection, user, isCurrent, leave) {
  // The server decides first, and nothing is saved before its answer. Without an answer this fails too.
  const { approved } = await connection.access(user).catch(error => {
    if (error.code === 'permission-denied') return {};
    throw error;
  });
  if (!approved) {
    if (approved === false) await withAccountsLock(() => noteRefusal(user.uid));
    throw new VaultUiError('access.pending');
  }
  return withAccountsLock(async () => {
    if (!isCurrent()) return false;
    const known = savedAccount(user.uid);
    let scope;
    try {
      // Another tab can have added the first account just before. The browser may pass on its lock faster than its list.
      do {
        scope = scopeForSignIn(user.uid);
        await connection.saveSession(scope, user);
      } while (scopeForSignIn(user.uid) !== scope);
      if (activeAccount()?.uid !== user.uid) await leave();
      activateAccount(user);
      noteApproval(user.uid, firebaseOptions.projectId);
      leaveNote('hirz.signed-in', '1');
    } catch (error) {
      // No session stays behind for an account that is not in the list or is logged out.
      if (!known || known.out) await endSession(firebaseOptions.apiKey, scope);
      throw error instanceof VaultUiError ? error : new VaultUiError('accounts.addFailed');
    }
    return true;
  });
}

/**
 * The one sign-in of the app, for the sign-in page and for "Add account": Google, or an email with the
 * password of the sync account, each followed by the second step when the account has one.
 *
 * `connect` opens a temporary connection for each attempt. Nothing is saved before `signedIn`, which tells
 * whether the app opens now.
 */
export function bindSignIn({ desktop, connect, signedIn, askingForCode, openGoogle }) {
  const el = id => document.getElementById(id);
  const google = el('google-sign-in');
  const form = el('email-sign-in');
  const feedback = el('auth-error');
  const secondStep = el('second-step');
  const buttons = [google, ...form.querySelectorAll('button[value]')];
  let attempt = 0;
  let cancelCode;

  function setBusy(busy) {
    for (const button of buttons) button.disabled = busy;
  }

  function report(key) {
    feedback.textContent = key ? t(key) : '';
  }

  // Shows the code form in place of the sign-in form until the code is accepted or the user cancels.
  function askForCode(finish) {
    secondStep.hidden = false;
    secondStep.querySelector('[type=submit]').disabled = false;
    askingForCode(true);
    report();
    secondStep.elements.code.focus();
    return new Promise((resolve, reject) => {
      cancelCode = () => reject({ code: 'canceled' });
      secondStep.onsubmit = async event => {
        event.preventDefault();
        const submit = secondStep.querySelector('[type=submit]');
        const code = secondStep.elements.code.value;
        secondStep.reset();
        report();
        submit.disabled = true;
        try {
          resolve(await finish(code));
          return;
        } catch (error) {
          const key = secondStepFeedback(error.code);
          if (!key || key === 'mfa.expired') return reject(error);
          report(key);
          secondStep.elements.code.focus();
        }
        submit.disabled = false;
      };
    }).finally(() => {
      cancelCode = undefined;
      secondStep.reset();
    });
  }

  function closeCode() {
    if (secondStep.hidden) return;
    secondStep.hidden = true;
    askingForCode(false);
  }

  /** Runs one attempt. Leaving the page with `cancel` makes its result count for nothing. */
  async function run(work, describe) {
    const mine = ++attempt;
    const isCurrent = () => mine === attempt;
    report();
    setBusy(true);
    let connection;
    let done = false;
    try {
      connection = await connect();
      const withSecondStep = async start => {
        try {
          return await start();
        } catch (error) {
          const finish = connection.secondStep(error);
          if (!finish || !isCurrent()) throw error;
          return askForCode(finish);
        }
      };
      const user = await work(connection, withSecondStep, isCurrent);
      // The page for the code stays until the app opens, or until there is a refusal to show on the first one.
      if (user && isCurrent()) done = await signedIn(connection, user, isCurrent);
    } catch (error) {
      if (!isCurrent()) return;
      closeCode();
      if (error.code === 'canceled') return report();
      report(error instanceof VaultUiError ? error.key
        : secondStepFeedback(error.code) === 'mfa.expired' ? 'mfa.expired' : describe(error));
    } finally {
      await connection?.close().catch(() => {});
      if (isCurrent() && !done) {
        closeCode();
        setBusy(false);
      }
    }
  }

  google.onclick = () => openGoogle ? openGoogle() : void run(async (connection, withSecondStep, isCurrent) => {
    if (desktop) {
      report('access.windowsGoogleWaiting');
      google.disabled = false; // Pressed again, it starts over, and this attempt no longer counts.
      return (await withSecondStep(() => withGoogleWindow(token => {
        google.disabled = true;
        return connection.signInWithGoogleToken(token);
      }, isCurrent, async ({ user }) => (await connection.access(user)).approved))).user;
    }
    return (await withSecondStep(connection.signIn)).user;
  }, error => {
    if (desktop && typeof error === 'string' && error.startsWith('access.windowsGoogle')) return error;
    if (desktop && ['auth/invalid-credential', 'auth/invalid-idp-response'].includes(error.code)) {
      return 'access.windowsGoogleRejected';
    }
    return googleFeedback(error.code)
      ?? (error.code === 'auth/operation-not-allowed' ? 'access.googleUnavailable' : 'access.googleFailed');
  });

  // Enter presses the first submit button of a form. Only "Sign in" is one where it is not the first button, so Enter never
  // sends a reset or creates an account. The other buttons send the form themselves.
  let chosen;
  for (const button of form.querySelectorAll('button[type=button][value]')) button.onclick = () => {
    chosen = button.value;
    form.noValidate = chosen === 'reset'; // A reset needs only the email address.
    form.requestSubmit();
    form.noValidate = false;
    chosen = undefined;
  };

  form.onsubmit = event => {
    event.preventDefault();
    const action = chosen ?? (event.submitter?.value || 'login');
    const { email, password } = form.elements;
    if (!email.reportValidity()) return;
    const address = email.value.trim();
    const secret = password.value;
    password.value = '';
    void run(async (connection, withSecondStep, isCurrent) => {
      if (action === 'reset') {
        const sent = await requestPasswordReset(() => connection.resetPassword(address));
        if (isCurrent()) report(sent);
        return undefined;
      }
      const { user } = await (action === 'register'
        ? connection.register(address, secret)
        : withSecondStep(() => connection.signInWithPassword(address, secret)));
      if (user.emailVerified) return user;
      await connection.verifyEmail(user);
      if (isCurrent()) report(action === 'register' ? 'access.registrationPending' : 'access.verificationSent');
      return undefined;
    }, error => credentialFeedback(error.code) ?? emailErrors[error.code] ?? 'access.emailFailed');
  };
  setBusy(false);

  return {
    report,
    /** Gives up the attempt in progress, if any, and forgets what was typed. */
    cancel() {
      attempt++;
      cancelCode?.();
      closeCode();
      form.reset();
      report();
      setBusy(false);
    },
  };
}
