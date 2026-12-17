import { translate } from '../popup/i18n.js';

const el = id => document.getElementById(id);
const form = document.querySelector('form');
const port = chrome.runtime.connect({ name: 'hirz:prompt:' + location.hash.slice(1) });
const t = key => translate(document.documentElement.lang, key);
let busy = false;

function submit(payload) {
  if (busy || !document.hasFocus()) return;
  busy = true;
  el('status').textContent = t('site.working');
  el('verify').disabled = true;
  port.postMessage({ action: 'confirm', ...payload });
}

function password(wrong = false) {
  el('choices').replaceChildren();
  el('status').textContent = wrong ? t('error.wrongMaster') : '';
  form.hidden = false;
  el('master').focus();
}

function choice(label, select, primary = true) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = primary ? 'btn btn-primary' : 'btn btn-secondary';
  button.textContent = label;
  button.addEventListener('click', event => { if (event.isTrusted && !busy) select(); });
  el('choices').append(button);
}

function show(view) {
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
      choice(name === title ? name : name + ' · ' + title, () => submit({ id }));
    }
  }
  el('choices').firstElementChild?.focus();
}

port.onMessage.addListener(result => {
  busy = false;
  el('verify').disabled = false;
  if (result.prompt) show(result.prompt);
  else if (result.passwordRequired) password(result.wrongPassword);
});
port.onDisconnect.addListener(() => {
  el('master').value = '';
  document.body.hidden = true;
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (event.isTrusted && el('master').value) submit({ password: el('master').value });
  el('master').value = '';
});
for (const action of ['cancel', 'browser']) {
  el(action).addEventListener('click', event => {
    if (event.isTrusted) port.postMessage({ action });
  });
}
document.addEventListener('keydown', event => {
  if (event.isTrusted && event.key === 'Escape') port.postMessage({ action: 'cancel' });
});
