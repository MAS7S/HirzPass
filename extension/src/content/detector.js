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

function hasVerificationHint(input) {
  return OTP_RE.test(getInputHints(input));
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
  const sixDigits = /^(?:\\d|\[0-9\])\{6\}$/.test(input.getAttribute('pattern') || '');
  if ((numericMode && maxLen === 6 || sixDigits) && type !== 'password' &&
      !USERNAME_RE.test(hints) && !/postal|zip|card|address|cc-|cvv|cvc|amount/i.test(hints)) {
    return 'totp';
  }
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

export function isGenericUsernameCandidate(input) {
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

function passwordRole(input) {
  const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
  if (autocomplete.includes('current-password')) return 'current';
  const hints = getInputHints(input);
  if (!autocomplete.includes('new-password') && /(?:old|current)[-_ ]*(?:pass|pwd)|الحالية|القديمة/i.test(hints)) return 'current';
  if (/confirm|repeat|re[-_ ]?(?:type|enter)|تأكيد|إعادة إدخال/i.test(hints)) return 'confirm';
  if (autocomplete.includes('new-password') || /(?:new|create|signup)[-_ ]*(?:pass|pwd)|كلمة (?:ال)?مرور (?:ال)?جديدة/i.test(hints)) return 'new';
  if (/sign[-_ ]?up|register|registration/i.test([input.form?.id, input.form?.name].join(' '))) return 'new';
  return 'unknown';
}

export function generationFields(anchor) {
  if (classifyInput(anchor) !== 'password' || passwordRole(anchor) === 'current') return [];
  const scope = anchor.form || anchor.closest?.('[role="form"]');
  const section = input => input.getAttribute('autocomplete')?.match(/section-\S+/i)?.[0];
  const candidates = scope ? Array.from(scope.elements || scope.querySelectorAll('input')).filter(input =>
    input.form === anchor.form && classifyInput(input) === 'password' && passwordRole(input) !== 'current' &&
    section(input) === section(anchor)
  ) : [anchor];
  const marked = candidates.filter(input => passwordRole(input) !== 'unknown');
  const pair = candidates.length === 2 && passwordRole(candidates[1]) === 'confirm'
    ? candidates : marked;
  if (!pair.includes(anchor)) return [];
  return pair.length === 2 ? pair : [anchor];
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
  let capturePasswordInput = null;
  let totpInput = null;

  for (const entry of all) {
    if (entry.kind === 'username' && !usernameInput) {
      usernameInput = entry.input;
    } else if (entry.kind === 'password') {
      if (entry.input.form === anchorInput?.form && passwordRole(entry.input) === 'new') {
        capturePasswordInput ||= entry.input;
      }
      const ac = (entry.input.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('new-password')) {
        newPasswordInput = entry.input;
      } else if (!passwordInput) {
        passwordInput = entry.input;
      }
    } else if (entry.kind === 'totp' && !totpInput && hasVerificationHint(entry.input)) {
      // Length alone is sufficient for a targeted fill, never for an adjacent field.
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
    capturePasswordInput,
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
    attributeFilter: ['type', 'autocomplete', 'inputmode', 'maxlength', 'pattern', 'hidden', 'style', 'class', 'disabled', 'readonly'],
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
