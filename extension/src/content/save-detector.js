import { classifyInput, findRelatedFields } from './detector.js';

/**
 * Detects user-submitted login, signup, or password-change credentials
 * while ignoring unchanged autofilled values.
 */
export function createSaveDetector({ onCapture }) {
  let autofilledUsername = '';
  let autofilledPassword = '';
  let lastEditedUsername = '';
  let lastEditedPassword = '';
  let lastSubmittedHash = '';
  let lastSubmittedAt = 0;

  function markAutofilled(username, password) {
    autofilledUsername = typeof username === 'string' ? username : '';
    autofilledPassword = typeof password === 'string' ? password : '';
  }

  function readCandidateFromScope(anchor) {
    const fields = findRelatedFields(anchor);
    const username = (fields.usernameInput?.value ?? lastEditedUsername ?? '').trim();
    const password = fields.capturePasswordInput?.value || fields.passwordInput?.value || lastEditedPassword || '';
    return { username, password };
  }

  function maybeEmitCapture(username, password) {
    if (!password || password.length > 4096) return;
    if (username === autofilledUsername && password === autofilledPassword) return;

    const now = Date.now();
    const signature = `${username}\u0000${password.length}`;
    if (signature === lastSubmittedHash && now - lastSubmittedAt < 1500) return;

    lastSubmittedHash = signature;
    lastSubmittedAt = now;
    void onCapture({ username, password });
  }

  function handleInput(event) {
    const target = event.composedPath?.()[0] ?? event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const kind = classifyInput(target);
    if (kind === 'username') {
      lastEditedUsername = target.value.trim();
    } else if (kind === 'password') {
      lastEditedPassword = target.value;
    }
  }

  function handleSubmit(event) {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const anyInput = form.querySelector('input[type="password"], input[type="email"], input[type="text"]');
    const { username, password } = readCandidateFromScope(anyInput);
    maybeEmitCapture(username, password);
  }

  function handleClick(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest('button, input[type="submit"], [role="button"]');
    if (!button) return;
    if (button instanceof HTMLButtonElement && button.type === 'button' && !lastEditedPassword) {
      return;
    }
    const form = button.closest('form');
    const anchor = form?.querySelector('input[type="password"]') || document.activeElement;
    const { username, password } = readCandidateFromScope(anchor instanceof HTMLInputElement ? anchor : null);
    maybeEmitCapture(username, password);
  }

  function handleKeyDown(event) {
    if (event.key !== 'Enter') return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const kind = classifyInput(target);
    if (kind !== 'password' && kind !== 'username') return;
    const { username, password } = readCandidateFromScope(target);
    maybeEmitCapture(username, password);
  }

  function handlePageHide() {
    if (lastEditedPassword) {
      maybeEmitCapture(lastEditedUsername, lastEditedPassword);
    }
  }

  document.addEventListener('input', handleInput, true);
  document.addEventListener('change', handleInput, true);
  document.addEventListener('submit', handleSubmit, true);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('pagehide', handlePageHide, true);

  return {
    markAutofilled,
    reset() {
      autofilledUsername = '';
      autofilledPassword = '';
      lastEditedUsername = '';
      lastEditedPassword = '';
    },
    destroy() {
      document.removeEventListener('input', handleInput, true);
      document.removeEventListener('change', handleInput, true);
      document.removeEventListener('submit', handleSubmit, true);
      document.removeEventListener('click', handleClick, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('pagehide', handlePageHide, true);
    },
  };
}
