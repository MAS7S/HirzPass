import { translate } from '../popup/i18n.js';

const el = id => document.getElementById(id);
const form = document.querySelector('form');
const port = chrome.runtime.connect({ name: 'hirz:prompt:' + location.hash.slice(1) });
const t = key => translate(document.documentElement.lang, key);
let busy = false;

let autoBiometricAttempted = false;
let autoBiometricSuppressed = false;
let currentView;
let finished = false;
let unlockOnly = false;

function showMaster(visible) {
  const toggle = el('toggle-master');
  el('master').type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.setAttribute('aria-label', t(visible ? 'action.hide' : 'action.show'));
  toggle.querySelector('.eye-open').toggleAttribute('hidden', visible); // An SVG has no `hidden` property.
  toggle.querySelector('.eye-closed').toggleAttribute('hidden', !visible);
}
el('toggle-master').addEventListener('click', () => showMaster(el('master').type === 'password'));

function tryAutoUnlock() {
  if (finished || busy || autoBiometricAttempted || autoBiometricSuppressed ||
      !currentView?.locked || !currentView.hello || currentView.create || // The person first chooses to save.
      document.body.hidden ||
      document.visibilityState !== 'visible' || !document.hasFocus()) return;
  autoBiometricAttempted = true;
  submit({}, 'unlock');
}

function finish(action) {
  if (finished) return;
  finished = true;
  autoBiometricSuppressed = true;
  el('master').value = '';
  showMaster(false);
  document.body.hidden = true;
  window.removeEventListener('focus', tryAutoUnlock);
  document.removeEventListener('visibilitychange', tryAutoUnlock);
  if (action) port.postMessage({ action });
}

window.addEventListener('focus', tryAutoUnlock);
document.addEventListener('visibilitychange', tryAutoUnlock);

function submit(payload, action = 'confirm') {
  if (finished || busy || !document.hasFocus()) return;
  autoBiometricSuppressed = true;
  unlockOnly = action === 'unlock';
  busy = true;
  el('status').textContent = t('site.working');
  el('verify').disabled = true;
  port.postMessage({ action, ...payload });
}

function password(wrong = false) {
  autoBiometricSuppressed = true;
  el('choices').replaceChildren();
  el('status').textContent = wrong ? t('error.wrongMaster') : '';
  form.hidden = false;
  showMaster(false);
  el('master').focus();
}

function choice(label, select, primary = true, account = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = primary ? 'btn btn-primary' : 'btn btn-secondary';
  if (account) button.classList.add('account-choice');
  button.textContent = label;
  button.addEventListener('click', event => { if (event.isTrusted && !busy) select(); });
  el('choices').append(button);
}

function show(view) {
  currentView = view;
  const { language, theme, create, accounts } = view;
  document.documentElement.lang = language;
  document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  el('title').textContent = t(create ? 'site.create' : 'site.get');
  el('origin').textContent = view.origin + (new URL(view.origin).hostname === view.rp ? '' : ' · ' + view.rp);
  el('account').textContent = create
    ? [...new Set([view.site, view.username, view.displayName].filter(Boolean))].join(' · ')
    : accounts.length ? t('site.choose') : t('unlock.title');
  el('cancel').setAttribute('aria-label', t('site.cancel'));
  el('browser').textContent = t('site.browser');
  el('label').textContent = t('unlock.master');
  el('verify').textContent = t('site.verify');
  el('status').textContent = '';
  el('choices').replaceChildren();
  form.hidden = true;
  document.body.hidden = false;
  if (create) {
    choice(t('site.save'), () => submit({}));
  } else if (view.locked) {
    if (!view.hello) return password();
    choice(t('site.hello'), () => submit({}));
    choice(t('site.password'), () => password(), false);
  } else {
    for (const { name, title, id } of accounts) {
      choice(name === title ? name : name + ' · ' + title, () => submit({ id }), true, true);
    }
  }
  el('choices').firstElementChild?.focus();
  requestAnimationFrame(tryAutoUnlock);
}

port.onMessage.addListener(result => {
  if (finished) return;
  busy = false;
  el('verify').disabled = false;
  if (result.prompt) show(result.prompt);
  else if (result.passwordRequired) password(result.wrongPassword);
  else if (result.failed) {
    show(currentView);
    el('status').textContent = t('error.generic');
  }
});
port.onDisconnect.addListener(() => finish());
form.addEventListener('submit', event => {
  event.preventDefault();
  if (event.isTrusted && el('master').value) submit({ password: el('master').value }, unlockOnly ? 'unlock' : 'confirm');
  el('master').value = '';
  showMaster(false);
});
for (const action of ['cancel', 'browser']) {
  el(action).addEventListener('click', event => {
    if (event.isTrusted) finish(action);
  });
}
document.addEventListener('keydown', event => {
  if (event.isTrusted && event.key === 'Escape') finish('cancel');
});
