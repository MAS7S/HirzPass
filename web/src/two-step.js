import qrcode from 'qrcode-generator';
import { settingName } from './accounts.js';
import { googleFeedback, secondStepFeedback } from './auth-feedback.js';

const FRESH_MS = 4 * 60_000; // Firebase accepts account changes for a few minutes after a sign-in.
const KEEP_MS = 10 * 60_000;
const ENABLED_KEY = settingName('two-step.enabled');
const RESUME_KEY = 'hirz.two-step.resume';

function qrImage(text) {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  const size = code.getModuleCount();
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${size + 8} ${size + 8}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

/** Turns the second sign-in step of the HirzPass account on and off. Firebase checks the codes at every sign-in. */
export function createTwoStep({ el, t, action, message, errorKey, openSignIn, getConnection, getSession, copy, withGoogle, googleAgain }) {
  const dialog = el('mfa-dialog');
  const input = el('mfa-switch');
  const forms = { confirm: el('mfa-confirm'), code: el('mfa-code'), setup: el('mfa-setup') };
  // The change in progress. It outlives a lock, because reading a code means leaving the app.
  let flow;
  let suspended = false;
  let known = false;

  const account = () => getConnection()?.currentUser() ?? undefined;
  const isEnabled = () => {
    try { return Boolean(account()) && localStorage.getItem(ENABLED_KEY) === account().uid; } catch { return false; }
  };
  const describe = error => {
    if (typeof error === 'string') return t(error);
    const key = secondStepFeedback(error.code) ?? googleFeedback(error.code) ?? errorKey(error);
    // An answer the app does not know keeps its code, so that it can be reported.
    return key === 'error.generic' && error.code ? `${t(key)} \u2068(${error.code})\u2069` : t(key);
  };

  function remember(user, enabled) {
    try {
      if (enabled) localStorage.setItem(ENABLED_KEY, user.uid);
      else if (localStorage.getItem(ENABLED_KEY) === user.uid) localStorage.removeItem(ENABLED_KEY);
    } catch { /* The next check reads the real state again. */ }
    known = user.uid;
    render();
  }

  function render() {
    input.checked = isEnabled();
    input.disabled = !account() || known !== account().uid;
  }

  async function refresh() {
    const user = account();
    if (!user) return render();
    try {
      if (!navigator.onLine) throw new Error('offline');
      remember(user, Boolean(await getConnection().secondFactor(user)));
    } catch {
      known = false; // Offline: show the last known state, but do not offer to change it.
      render();
    }
  }

  function clearForms() {
    for (const form of Object.values(forms)) {
      form.reset();
      form.querySelector('.form-message').textContent = '';
    }
    el('mfa-qr').replaceChildren();
    el('mfa-key').textContent = '';
  }

  function label(target, key) {
    target.dataset.i18n = key;
    target.textContent = t(key);
  }

  function show(stage, feedback = '') {
    if (!flow) return;
    flow.stage = stage;
    if (!getSession()) return;
    clearForms();
    for (const [name, form] of Object.entries(forms)) form.hidden = name !== stage;
    const submit = forms[stage].querySelector('[type=submit]');
    if (stage === 'confirm') {
      const password = forms.confirm.elements.password;
      const { google, signInAgain } = flow;
      password.disabled = password.closest('.eye-field').hidden = google;
      label(el('mfa-confirm-help'), signInAgain ? 'mfa.signInAgain' : flow.on ? 'mfa.confirm' : 'mfa.turnOffHelp');
      label(submit, signInAgain ? 'sync.signIn' : !google ? 'mfa.continue' : withGoogle ? 'access.google' : 'mfa.turnOff');
    } else if (stage === 'code') {
      label(submit, flow.on ? 'mfa.continue' : 'mfa.turnOff');
    } else {
      el('mfa-qr').replaceChildren(qrImage(flow.setup.url));
      el('mfa-key').textContent = flow.setup.key;
    }
    forms[stage].querySelector('.form-message').textContent = feedback;
    if (!dialog.open) dialog.showModal();
  }

  function done(on) {
    flow = undefined;
    if (dialog.open) dialog.close();
    remember(account(), on);
    message(on ? 'mfa.turnedOn' : 'mfa.turnedOff');
  }

  async function open(on) {
    const user = account();
    if (!user) return;
    const connection = getConnection();
    const { google, age } = await connection.signInDetails(user);
    const fresh = Math.abs(age) < FRESH_MS;
    flow = { on, uid: user.uid, google, started: Date.now(), signInAgain: google && !withGoogle && !fresh };
    if (on && fresh) await confirmed();
    else show('confirm');
  }

  // Runs once the user has proved who they are.
  async function confirmed() {
    const current = flow;
    const user = account();
    const connection = getConnection();
    const factor = await connection.secondFactor(user);
    if (current !== flow) return;
    if (!current.on) {
      if (factor) await connection.removeSecondFactor(user, factor);
      return done(false);
    }
    if (factor) return done(true);
    try {
      const setup = await connection.startSecondFactor(user);
      if (current !== flow) return;
      flow.setup = setup;
    } catch (error) {
      if (error.code !== 'auth/requires-recent-login' || current !== flow) throw error;
      flow.signInAgain = flow.google && !withGoogle;
      return show('confirm');
    }
    show('setup');
  }

  const submit = (form, run) => {
    form.onsubmit = event => {
      event.preventDefault();
      const current = flow;
      void action(form, () => run(current), event.submitter, describe);
    };
  };

  submit(forms.confirm, async current => {
    if (current.signInAgain) {
      sessionStorage.setItem(RESUME_KEY, JSON.stringify({ on: current.on, uid: current.uid }));
      return openSignIn();
    }
    const connection = getConnection();
    const attempt = current.attempt = (current.attempt ?? 0) + 1;
    const isLatest = () => current === flow && current.attempt === attempt;
    try {
      if (!current.google) {
        const field = forms.confirm.elements.password;
        const password = field.value;
        field.value = '';
        await connection.confirmPassword(account(), password);
      } else if (withGoogle) {
        const button = forms.confirm.querySelector('[type=submit]');
        if (googleAgain) button.disabled = false; // Pressed again, it starts over, and this attempt no longer counts.
        await withGoogle(token => {
          button.disabled = true;
          return connection.confirmGoogle(account(), token);
        }, isLatest);
      }
    } catch (error) {
      if (!isLatest()) return;
      const finish = connection.secondStep(error);
      if (!finish) throw error;
      flow.finish = finish;
      return show('code');
    }
    if (current === flow) await confirmed();
  });

  submit(forms.code, async current => {
    const code = forms.code.elements.code.value;
    forms.code.reset();
    try {
      await current.finish(code);
    } catch (error) {
      if (secondStepFeedback(error.code) !== 'mfa.expired' || current !== flow) throw error;
      return show('confirm', describe(error));
    }
    if (current === flow) await confirmed();
  });

  submit(forms.setup, async current => {
    const field = forms.setup.elements.code;
    const code = field.value;
    field.value = '';
    try {
      await current.setup.finish(code);
    } catch (error) {
      // Firebase may have saved the change before the error.
      const saved = await getConnection().secondFactor(account()).catch(() => undefined);
      if (current !== flow) return;
      if (!saved) {
        const old = error.code === 'auth/requires-recent-login';
        if (!old && secondStepFeedback(error.code) !== 'mfa.expired') throw error;
        // This setup key can no longer be used. Confirming again makes a new one.
        flow.signInAgain = flow.google && !withGoogle;
        return show('confirm', t('mfa.expired'));
      }
    }
    if (current === flow) done(true);
  });

  input.onchange = () => {
    const on = input.checked;
    render(); // The switch moves only after Firebase confirms the change.
    input.disabled = true;
    void open(on).catch(error => {
      flow = undefined;
      message(secondStepFeedback(error.code) ?? errorKey(error));
    }).finally(render);
  };
  el('mfa-copy').onclick = () => void copy(flow?.setup?.key);
  dialog.addEventListener('close', () => {
    clearForms();
    if (!suspended && !dialog.open) flow = undefined;
  });

  return {
    render,
    refresh,
    suspend() {
      suspended = true;
      clearForms();
    },
    resume() {
      suspended = false;
      let saved;
      try {
        saved = JSON.parse(sessionStorage.getItem(RESUME_KEY));
        sessionStorage.removeItem(RESUME_KEY);
      } catch { /* Nothing to continue. */ }
      const uid = account()?.uid;
      if (flow && (flow.uid !== uid || Date.now() - flow.started > KEEP_MS)) flow = undefined;
      if (flow) show(flow.stage);
      else if (saved && saved.uid === uid) {
        void open(saved.on).catch(error => message(secondStepFeedback(error.code) ?? errorKey(error)));
      }
    },
  };
}
