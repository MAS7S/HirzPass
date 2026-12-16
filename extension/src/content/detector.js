const SKIP_INPUT_TYPES = new Set([
  'hidden', 'submit', 'button', 'reset', 'image', 'file',
  'checkbox', 'radio', 'range', 'color', 'date', 'datetime-local',
  'month', 'time', 'week', 'search',
]);

const CARD_OR_IGNORED_RE = /\b(cc[-_ ]?(number|num|name|exp|csc|cvc|cvv)|card[-_ ]?(number|num|holder|code|pin)|cvv|cvc|iban|routing|postal|zip|ssn|search|query|filter|captcha)\b/i;
const OTP_RE = /(one[-_ ]?time|totp|otp|2fa|mfa|passcode|pin[-_ ]?code|auth[-_ ]?code|verif(ication)?[-_ ]?(code|token)|security[-_ ]?code|رمز.*التحقق|رمز التحقق)/i;
const USERNAME_RE = /(user[-_ ]?(name|id)?|userid|e-?mail|login([-_ ]?id)?|logon|sign[-_ ]?in([-_ ]?id)?|account|identifier|handle|member([-_ ]?id)?|customer[-_ ]?id|employee[-_ ]?id|phone|mobile|اسم المستخدم|البريد|معر[ّ]?ف)/i;

function getInputHints(input) {
  const labelText = input.labels
    ? Array.from(input.labels, label => label.textContent || '').join(' ')
    : '';
  return [
    input.getAttribute('autocomplete') || '',
    input.name || '',
    input.id || '',
    input.placeholder || '',
    input.getAttribute('aria-label') || '',
    labelText,
  ].join(' ');
}

export function getDeepActiveElement(root = document) {
  let active = root?.activeElement || null;
  while (active && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

export function collectInputsDeep(root = document, seenRoots = new Set()) {
  if (!root || seenRoots.has(root)) return [];
  seenRoots.add(root);

  const inputs = [];
  if (typeof root.querySelectorAll === 'function') {
    for (const el of root.querySelectorAll('input')) {
      inputs.push(el);
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.hasAttribute?.('data-hirz-host')) continue;
      if (host.shadowRoot) {
        inputs.push(...collectInputsDeep(host.shadowRoot, seenRoots));
      }
    }
  }
  return inputs;
}

function collectOpenShadowRoots(root = document, out = new Set()) {
  if (!root || typeof root.querySelectorAll !== 'function') return out;
  for (const host of root.querySelectorAll('*')) {
    if (host.hasAttribute?.('data-hirz-host')) continue;
    if (host.shadowRoot && !out.has(host.shadowRoot)) {
      out.add(host.shadowRoot);
      collectOpenShadowRoots(host.shadowRoot, out);
    }
  }
  return out;
}

export function isVisibleInput(input) {
  if (!(input instanceof HTMLInputElement)) return false;
  if (input.disabled || input.readOnly) return false;
  const type = (input.type || 'text').toLowerCase();
  if (SKIP_INPUT_TYPES.has(type)) return false;
  const rect = input.getBoundingClientRect();
  if (rect.width < 16 || rect.height < 14) return false;
  const style = globalThis.getComputedStyle?.(input);
  if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) {
    return false;
  }
  return true;
}

export function classifyInput(input) {
  if (!isVisibleInput(input)) return null;
  const type = (input.type || 'text').toLowerCase();
  const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase();
  const hints = getInputHints(input);

  if (CARD_OR_IGNORED_RE.test(hints) && !autocomplete.includes('username') && !autocomplete.includes('email')) {
    return null;
  }

  if (autocomplete.includes('one-time-code')) {
    return 'totp';
  }

  const maxLen = input.maxLength;
  const numericMode = input.inputMode === 'numeric' || type === 'number' || type === 'tel';
  if (OTP_RE.test(hints) && (numericMode || (maxLen >= 4 && maxLen <= 8) || type === 'text' || type === 'password')) {
    return 'totp';
  }

  if (type === 'password' || autocomplete.includes('current-password') || autocomplete.includes('new-password')) {
    return 'password';
  }

  if (
    type === 'email' ||
    autocomplete.includes('username') ||
    autocomplete.includes('email')
  ) {
    return 'username';
  }

  if ((type === 'text' || type === 'tel') && USERNAME_RE.test(hints)) {
    return 'username';
  }

  return null;
}

function isGenericUsernameCandidate(input) {
  if (!isVisibleInput(input)) return false;
  const type = (input.type || 'text').toLowerCase();
  if (type !== 'text' && type !== 'email' && type !== 'tel') return false;
  const hints = getInputHints(input);
  return !CARD_OR_IGNORED_RE.test(hints) && !OTP_RE.test(hints);
}

export function scanLoginInputs(root = document) {
  const inputs = collectInputsDeep(root);
  const results = [];
  const classified = new Map();

  for (const input of inputs) {
    const kind = classifyInput(input);
    if (kind) {
      classified.set(input, kind);
      results.push({ input, kind });
    }
  }

  // Fallback for forms with a password field whose preceding username text input has an obscure name/id.
  for (let i = 0; i < inputs.length; i++) {
    if (classified.get(inputs[i]) !== 'password') continue;
    const form = inputs[i].form;
    const hasUserInScope = results.some(
      entry => entry.kind === 'username' && (form ? entry.input.form === form : true),
    );
    if (hasUserInScope) continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = inputs[j];
      if (form && prev.form !== form) continue;
      if (!classified.has(prev) && isGenericUsernameCandidate(prev)) {
        classified.set(prev, 'username');
        results.push({ input: prev, kind: 'username' });
        break;
      }
    }
  }

  return results;
}

export function findRelatedFields(anchorInput) {
  const rootNode = anchorInput?.getRootNode?.();
  const scope = anchorInput?.form
    || (rootNode instanceof ShadowRoot ? rootNode : null)
    || anchorInput?.closest?.('[role="form"], main, section, body')
    || document;
  const scanned = scanLoginInputs(scope);
  const all = scanned.length ? scanned : scanLoginInputs(document);

  let usernameInput = null;
  let passwordInput = null;
  let newPasswordInput = null;
  let totpInput = null;

  for (const entry of all) {
    if (entry.kind === 'username' && !usernameInput) {
      usernameInput = entry.input;
    } else if (entry.kind === 'password') {
      const ac = (entry.input.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('new-password')) {
        newPasswordInput = entry.input;
      } else if (!passwordInput) {
        passwordInput = entry.input;
      }
    } else if (entry.kind === 'totp' && !totpInput) {
      totpInput = entry.input;
    }
  }

  const anchorKind = anchorInput
    ? (all.find(entry => entry.input === anchorInput)?.kind ?? classifyInput(anchorInput))
    : null;
  if (anchorKind === 'username') usernameInput = anchorInput;
  if (anchorKind === 'password') passwordInput = anchorInput;
  if (anchorKind === 'totp') totpInput = anchorInput;

  return {
    usernameInput,
    passwordInput: passwordInput || newPasswordInput,
    totpInput,
  };
}

export function setNativeInputValue(input, value) {
  if (!input || typeof value !== 'string') return false;
  try {
    input.focus({ preventScroll: true });
  } catch {
    // Ignore focus errors in background or detached nodes.
  }
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return true;
}

export function observeLoginFields(onChange) {
  let timer = null;
  const observedRoots = new WeakSet();
  const observerConfig = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['type', 'autocomplete', 'hidden', 'style', 'class', 'disabled', 'readonly'],
  };

  let observer = null;
  const attachShadowObservers = () => {
    if (!observer) return;
    for (const shadowRoot of collectOpenShadowRoots(document)) {
      if (!observedRoots.has(shadowRoot)) {
        observedRoots.add(shadowRoot);
        observer.observe(shadowRoot, observerConfig);
      }
    }
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      attachShadowObservers();
      onChange(scanLoginInputs(document));
    }, 120);
  };

  observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.target instanceof Element && mutation.target.hasAttribute('data-hirz-host')) {
        continue;
      }
      schedule();
      break;
    }
  });

  if (document.documentElement) {
    observedRoots.add(document.documentElement);
    observer.observe(document.documentElement, observerConfig);
  }

  schedule();
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}
