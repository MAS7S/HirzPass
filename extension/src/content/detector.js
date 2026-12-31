import { hasLoginSign, isAddress } from './address-form.js';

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
  if (input.isConnected === false || input.disabled || input.readOnly || input.hidden ||
      input.matches?.(':disabled') || input.closest?.('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (input.checkVisibility && !input.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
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
  const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
  const hints = getInputHints(input);

  const context = [hints, input.form?.id, input.form?.name, input.form?.getAttribute?.('aria-label')].join(' ');
  if (CARD_OR_IGNORED_RE.test(hints.replaceAll('_', ' ')) ||
      /search|query|filter|captcha|newsletter|subscribe|mailing[-_ ]?list/i.test(context) ||
      input.closest?.('[role="search"], [role="searchbox"], search') ||
      autocomplete.some(token => token.startsWith('cc-'))) {
    return null;
  }

  if (!['text', 'email', 'tel', 'number', 'password'].includes(type)) return null;
  if (type === 'password' && (autocomplete.includes('username') || autocomplete.includes('email'))) return null;
  if (autocomplete.includes('one-time-code')) return type === 'email' ? null : 'totp';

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

  if (type === 'password') return 'password';
  if (type === 'number' || autocomplete.includes('current-password') || autocomplete.includes('new-password')) return null;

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
  return collectInputsDeep(root).map(input => ({ input, kind: classifyInput(input) })).filter(entry => entry.kind);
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

function section(input) {
  return input.getAttribute('autocomplete')?.toLowerCase().split(/\s+/).find(token => token.startsWith('section-'));
}

function scopeOf(input) {
  return input.form || input.closest?.('[role="form"], dialog, section') || input.parentNode;
}

const MAX_WRAPPER_DEPTH = 6;
const COMPLEMENT = { username: 'password', password: 'username' };

function sameGroup(input, anchor) {
  return input instanceof HTMLInputElement && input.form === anchor.form &&
    input.getRootNode?.() === anchor.getRootNode?.() && section(input) === section(anchor);
}

function isBoundary(node) {
  return !node || typeof node.querySelectorAll !== 'function' ||
    node === document.body || node === document.documentElement;
}

// Native form ownership takes precedence over DOM containment. Without a form,
// pair a username with a password that lives in a sibling wrapper by climbing to
// the nearest ancestor holding both, never past the page body or a shadow root.
function relatedInputs(anchor) {
  if (anchor.form) {
    return Array.from(anchor.form.elements || anchor.form.querySelectorAll('input')).filter(input => sameGroup(input, anchor));
  }
  const scope = scopeOf(anchor);
  if (isBoundary(scope)) return [anchor];
  const nearest = Array.from(scope.querySelectorAll('input')).filter(input =>
    sameGroup(input, anchor) && scopeOf(input) === scope);
  const wanted = COMPLEMENT[classifyInput(anchor)];
  if (!wanted) return nearest;
  let ancestor = scope;
  for (let depth = 0; depth < MAX_WRAPPER_DEPTH && !isBoundary(ancestor); depth++) {
    const inputs = Array.from(ancestor.querySelectorAll('input')).filter(input => sameGroup(input, anchor));
    if (inputs.some(input => input !== anchor && classifyInput(input) === wanted)) return inputs;
    if (ancestor.matches?.('[role="form"], dialog, section')) break;
    ancestor = ancestor.parentNode;
  }
  return nearest;
}

// In doubt it is a login, so everything around is read for a sign of one, also beyond the nearest address.
function inAddressForm(anchor, known) {
  const read = (scope, inputs) => {
    if (!known.has(scope)) {
      const all = inputs();
      const shown = all.filter(isVisibleInput);
      const login = hasLoginSign(all, shown) || shown.some(input => classifyInput(input) === 'totp');
      known.set(scope, { login, address: !login && isAddress(shown) });
    }
    return known.get(scope);
  };
  if (anchor.form) {
    return read(anchor.form, () => Array.from(anchor.form.elements || anchor.form.querySelectorAll('input'))
      .filter(input => input instanceof HTMLInputElement)).address;
  }
  let address = false;
  let ancestor = anchor.parentNode;
  for (let depth = 0; depth < MAX_WRAPPER_DEPTH && !isBoundary(ancestor); depth++) {
    const around = ancestor;
    const found = read(around, () => Array.from(around.querySelectorAll('input')).filter(input => input instanceof HTMLInputElement && !input.form));
    if (found.login) return false;
    address ||= found.address;
    ancestor = ancestor.parentNode;
  }
  return address;
}

/**
 * Whether HirzPass shows itself at a field without being asked. The menu, the shortcut and the popup work in every field.
 * [known] remembers what was read, for all fields of one scan.
 */
export function offersLogin(input, known = new Map()) {
  const kind = classifyInput(input);
  return Boolean(kind) && !(kind === 'username' && inAddressForm(input, known));
}

export function generationFields(anchor) {
  if (classifyInput(anchor) !== 'password' || passwordRole(anchor) === 'current') return [];
  const candidates = relatedInputs(anchor).filter(input =>
    classifyInput(input) === 'password' && passwordRole(input) !== 'current');
  const marked = candidates.filter(input => passwordRole(input) !== 'unknown');
  const pair = candidates.length === 2 && passwordRole(candidates[1]) === 'confirm'
    ? candidates : marked;
  if (!pair.includes(anchor)) return [];
  return pair.length === 2 ? pair : [anchor];
}

function loginPassword(input) {
  return ['current', 'unknown'].includes(passwordRole(input));
}

export function findRelatedFields(anchor) {
  if (!anchor) return {};
  const inputs = relatedInputs(anchor);
  const unique = candidates => candidates.length === 1 ? candidates[0] : null;
  const groups = { username: [], password: [], totp: [] };
  for (const input of inputs) groups[classifyInput(input)]?.push(input);
  const { username: users, password: passwords, totp: codes } = groups;
  const logins = passwords.filter(loginPassword);
  return {
    usernameInput: users.includes(anchor) ? anchor : unique(users),
    passwordInput: logins.includes(anchor) ? anchor : unique(logins),
    capturePasswordInput: passwords.find(input => passwordRole(input) === 'new') || null,
    totpInput: codes.includes(anchor) ? anchor : unique(codes.filter(hasVerificationHint)),
  };
}

function targetsFor(anchor, kind) {
  const role = classifyInput(anchor);
  if (!role || !anchor.isConnected) return [];
  if (kind === 'generated') {
    if (role !== 'password' || passwordRole(anchor) === 'current') return [];
    const fields = generationFields(anchor);
    return (fields.length ? fields : [anchor]).map(input => ({ input, key: 'value' }));
  }
  if (role === 'password' && !loginPassword(anchor)) return [];
  if (kind !== 'login' && role !== kind) return [];
  if (role === 'totp') return hasVerificationHint(anchor) ? [{ input: anchor, key: 'totpCode' }] : [];
  if (kind !== 'login') return [{ input: anchor, key: role }];
  const fields = findRelatedFields(anchor);
  return [
    { input: fields.usernameInput, key: 'username' },
    { input: fields.passwordInput, key: 'password' },
    { input: fields.totpInput, key: 'totpCode' },
  ].filter(target => target.input);
}

// Snapshot identities before asynchronous work. Never redirect a pending fill
// to replacement controls, even when they carry identical autocomplete hints.
export function prepareFill(anchor, kind) {
  const targets = targetsFor(anchor, kind);
  if (!targets.some(target => target.input === anchor)) return null;
  const owner = scopeOf(anchor);
  const root = anchor.getRootNode?.();
  const group = section(anchor);
  const role = classifyInput(anchor);
  function valid(target) {
    return scopeOf(anchor) === owner && anchor.getRootNode?.() === root &&
      section(anchor) === group && classifyInput(anchor) === role &&
      targetsFor(anchor, kind).some(({ input, key }) => input === target.input && key === target.key);
  }
  return {
    anchor,
    includeTotp: targets.some(target => target.key === 'totpCode'),
    apply(values) {
      const filled = {};
      for (const target of targets) {
        const value = values[target.key];
        if (typeof value !== 'string' || !value || !valid(target)) continue;
        if (setNativeInputValue(target.input, value, () => valid(target))) filled[target.key] = value;
      }
      return Object.keys(filled).length ? filled : null;
    },
  };
}

export function preferredInput(entries, preferred, kind = 'login') {
  const active = getDeepActiveElement();
  if (active instanceof HTMLInputElement) return active;
  if (active?.isContentEditable || active?.tagName === 'TEXTAREA') return null;
  if (preferred) return preferred;
  // Without an explicit anchor accept only a single unambiguous group.
  const candidates = entries.filter(entry => {
    if (kind === 'generated') return entry.kind === 'password' && passwordRole(entry.input) !== 'current';
    if (entry.kind === 'totp') return hasVerificationHint(entry.input);
    return kind === 'login' && (entry.kind === 'username' || loginPassword(entry.input));
  });
  const first = candidates.find(entry => entry.kind === 'password')?.input || candidates[0]?.input;
  if (!first) return null;
  const targets = targetsFor(first, kind);
  return candidates.every(({ input }) => targets.some(target => target.input === input)) ? first : null;
}

function setNativeInputValue(input, value, valid) {
  try {
    input.focus({ preventScroll: true });
  } catch {
    return false;
  }
  // A page focus handler may synchronously move, hide or retype this input.
  if (!valid()) return false;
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
