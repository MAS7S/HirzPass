// The eye in a password field, for the pages of the app and the sign-in page.
import { t } from './i18n.js';

export function showPassword(control, visible) {
  const input = control.parentElement.querySelector('input');
  input.type = visible ? 'text' : 'password';
  const field = input.closest('label').querySelector('span').textContent;
  control.setAttribute('aria-label', t(visible ? 'editor.hideNamed' : 'editor.showNamed', { field }));
  control.setAttribute('aria-pressed', String(visible));
}

export function hidePasswords(root) {
  for (const control of root.querySelectorAll('.eye-button')) showPassword(control, false);
}

export function bindEyes() {
  for (const control of document.querySelectorAll('.eye-button')) {
    control.onclick = () => showPassword(control, control.getAttribute('aria-pressed') !== 'true');
  }
}
