// The eye in a password field, for the pages of the app and the sign-in page.
import { t } from './i18n.js';

export function showPassword(control, visible) {
  const input = control.parentElement.querySelector('input');
  input.type = visible ? 'text' : 'password';
  const field = input.closest('label')?.querySelector('span').textContent ?? input.placeholder;
  control.setAttribute('aria-label', t(visible ? 'editor.hideNamed' : 'editor.showNamed', { field }));
  control.setAttribute('aria-pressed', String(visible));
}

export function hidePasswords(root) {
  for (const control of root.querySelectorAll('.eye-button')) showPassword(control, false);
}

/** The names follow the language of the app. What is shown stays shown. */
export function nameEyes() {
  for (const control of document.querySelectorAll('.eye-button')) {
    showPassword(control, control.getAttribute('aria-pressed') === 'true');
  }
}

function bind(control) {
  control.onclick = () => showPassword(control, control.getAttribute('aria-pressed') !== 'true');
}

/** Gives a field made by the code its eye. Returns the box that holds both. */
export function withEye(input) {
  const box = document.createElement('div');
  box.className = 'eye-field name-above';
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'eye-button';
  const icon = document.createElement('span');
  icon.className = 'icon icon-eye-filled';
  icon.setAttribute('aria-hidden', 'true');
  control.append(icon);
  box.append(input, control);
  showPassword(control, false);
  bind(control);
  return box;
}

export function bindEyes() {
  document.querySelectorAll('.eye-button').forEach(bind);
  // Sending or clearing a form, a lock, which clears them all, and closing a page hide the text again.
  for (const type of ['submit', 'reset', 'close']) {
    document.addEventListener(type, ({ target }) => { if (target instanceof Element) hidePasswords(target); }, true);
  }
}
