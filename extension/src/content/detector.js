const SKIP_INPUT_TYPES = new Set([
  'hidden', 'submit', 'button', 'reset', 'image', 'file',
  'checkbox', 'radio', 'range', 'color', 'date', 'datetime-local',
  'month', 'time', 'week',
]);

const CARD_OR_IGNORED_RE = /\b(cc[-_ ]?(number|num|name|exp|csc|cvc|cvv)|card[-_ ]?(number|num|holder|code|pin)|cvv|cvc|iban|routing|postal|zip|ssn|search|query|filter|captcha)\b/i;
const OTP_RE = /(one[-_ ]?time|totp|otp|2fa|mfa|passcode|pin[-_ ]?code|auth[-_ ]?code|verif(ication)?[-_ ]?(code|token)|security[-_ ]?code|رمز.*التحقق|رمز التحقق)/i;
const USERNAME_RE = /(user(name)?|e-?mail|login|account|identifier|handle|member|phone|mobile|اسم المستخدم|البريد)/i;

function getInputHints(input) {
  return [
    input.getAttribute('autocomplete') || '',
    input.name || '',
    input.id || '',
    input.placeholder || '',
    input.getAttribute('aria-label') || '',
  ].join(' ');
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

export function scanLoginInputs(root = document) {
  const inputs = root.querySelectorAll('input');
  const results = [];
  for (const input of inputs) {
    const kind = classifyInput(input);
    if (kind) {
      results.push({ input, kind });
    }
  }
  return results;
}

export function findRelatedFields(anchorInput) {
  const scope = anchorInput?.form || anchorInput?.closest?.('[role="form"], main, section, body') || document;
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

  const anchorKind = anchorInput ? classifyInput(anchorInput) : null;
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
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onChange(scanLoginInputs(document));
    }, 150);
  };

  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.target instanceof Element && mutation.target.hasAttribute('data-hirz-host')) {
        continue;
      }
      schedule();
      break;
    }
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['type', 'autocomplete', 'hidden', 'style', 'class', 'disabled', 'readonly'],
    });
  }

  schedule();
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}
