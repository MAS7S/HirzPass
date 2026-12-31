import { translate } from '../popup/i18n.js';
import { classifyInput, generationFields, isVisibleInput, offersLogin, prepareFill } from './detector.js';
import { createGenerator } from './generator.js';
import { createItemBadge } from './item-badge.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createLockSvg(size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.1');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '11');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '11');
  rect.setAttribute('rx', '2');
  rect.setAttribute('ry', '2');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M7 11V7a5 5 0 0 1 10 0v4');

  svg.append(rect, path);
  return svg;
}

// The eye of the popup, open or crossed out.
const EYE_OPEN = ['M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z', 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'];
const EYE_CLOSED = ['M9.88 9.88a3 3 0 1 0 4.24 4.24', 'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68',
  'M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61', 'M2 2 22 22'];

function createEyeSvg(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(name, value);
  }
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const OVERLAY_CSS = `
  :host {
    all: initial;
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 2147483647;
    font-family: Inter, "Segoe UI", system-ui, sans-serif;
  }
  * {
    box-sizing: border-box;
  }
  [hidden] { display: none !important; }
  .hirz-notice {
    position: fixed;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%);
    background: #153548;
    color: white;
    padding: 12px 18px;
    border-radius: 12px;
    font-size: 14px;
    box-shadow: 0 4px 16px #0003;
  }
  .hirz-badge {
    position: fixed;
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    border: 1px solid #d0dbe6;
    background: #ffffff;
    color: #125799;
    box-shadow: 0 2px 8px rgba(18, 87, 153, 0.16);
    cursor: pointer;
    padding: 0;
    transition: transform 0.12s ease, background-color 0.12s ease, color 0.12s ease;
  }
  .hirz-badge:hover {
    background: #125799;
    color: #ffffff;
    border-color: #125799;
    transform: scale(1.04);
  }
  .hirz-badge.is-loading {
    cursor: wait;
    background: #125799;
    color: #ffffff;
    border-color: #125799;
    animation: hirz-pulse 1s ease-in-out infinite;
  }
  @keyframes hirz-pulse {
    0%, 100% {
      transform: scale(1);
      opacity: 1;
    }
    50% {
      transform: scale(0.92);
      opacity: 0.72;
    }
  }
  .hirz-dropdown {
    position: fixed;
    pointer-events: auto;
    width: 286px;
    max-width: calc(100vw - 16px);
    max-height: 290px;
    overflow-y: auto;
    border-radius: 12px;
    border: 1px solid #dce4ec;
    background: #ffffff;
    color: #1b2a37;
    box-shadow: 0 14px 36px rgba(15, 23, 42, 0.22);
    padding: 6px;
    font-size: 13px;
    line-height: 1.4;
  }
  .hirz-dropdown[dir="rtl"] {
    font-family: "Noto Sans Arabic", "Segoe UI", Tahoma, system-ui, sans-serif;
  }
  .hirz-dd-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px 7px;
    border-bottom: 1px solid #e6edf3;
    margin-bottom: 4px;
    font-size: 11px;
    font-weight: 700;
    color: #125799;
  }
  .hirz-dd-brand {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .hirz-dd-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .hirz-dd-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    text-align: start;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: #1b2a37;
    padding: 7px 9px;
    cursor: pointer;
    font: inherit;
  }
  .hirz-dd-item:hover,
  .hirz-dd-item:focus-visible {
    background: #edf6ff;
    outline: none;
  }
  .hirz-dd-badge {
    flex: none;
    border-radius: 27%;
    background: linear-gradient(#6aeaef, #37d4dd);
  }
  .hirz-dd-meta {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .hirz-dd-title {
    font-weight: 650;
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hirz-dd-user {
    font-size: 11.5px;
    color: #5e6d7b;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hirz-dd-tag {
    flex: none;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 999px;
    background: #edf6ff;
    color: #125799;
  }
  .hirz-dd-empty {
    padding: 12px 10px;
    text-align: center;
    font-size: 12px;
    color: #5e6d7b;
  }
  .hirz-dd-unlock {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 6px;
  }
  .hirz-dd-bio-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    width: 100%;
    height: 34px;
    border-radius: 8px;
    border: 1px solid #bfdbfe;
    background: #edf6ff;
    color: #125799;
    font: inherit;
    font-size: 12.5px;
    font-weight: 650;
    cursor: pointer;
  }
  .hirz-dd-bio-btn:hover:not(:disabled) {
    background: #125799;
    border-color: #125799;
    color: #ffffff;
  }
  .hirz-dd-form {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .hirz-dd-input {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid #d0dbe6;
    background: #f8fafc;
    color: #1b2a37;
    font: inherit;
    font-size: 12.5px;
  }
  .hirz-dd-secret {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
  }
  .hirz-dd-secret .hirz-dd-input {
    padding-inline-end: 34px;
  }
  .hirz-dd-eye {
    position: absolute;
    inset-block: 0;
    inset-inline-end: 0;
    display: grid;
    place-items: center;
    width: 32px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: none;
    color: inherit;
    cursor: pointer;
  }
  .hirz-dd-input:focus {
    outline: none;
    border-color: #125799;
    background: #ffffff;
  }
  .hirz-dd-submit {
    flex: none;
    height: 32px;
    padding: 0 11px;
    border: 0;
    border-radius: 8px;
    background: #125799;
    color: #ffffff;
    font: inherit;
    font-size: 12px;
    font-weight: 650;
    cursor: pointer;
  }
  .hirz-dd-submit:hover:not(:disabled) {
    background: #0b4380;
  }
  .hirz-dd-bio-btn:disabled,
  .hirz-dd-submit:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .hirz-dd-error {
    font-size: 11.5px;
    color: #d93848;
    padding: 0 2px;
  }
  .hirz-generate { width: 100%; margin-block: 4px; }
  .hirz-generator {
    display: grid;
    gap: 9px;
    padding: 5px;
    font-size: 12px;
    accent-color: #2378d4;
  }
  .hirz-generator output {
    padding: 10px;
    font: 600 15px/1.4 ui-monospace, monospace;
    background: #287ad51a;
    border-radius: 8px;
    text-align: center;
    overflow-wrap: anywhere;
    user-select: none;
  }
  .hirz-generator label { display: flex; align-items: center; gap: 4px; cursor: pointer; }
  .hirz-generator input[type=range] { flex: 1; min-width: 0; }
  .hirz-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
  .hirz-options button {
    font: inherit;
    font-weight: 600;
    padding: 7px;
    border: 1px solid #819bb85c;
    border-radius: 8px;
    color: inherit;
    background: transparent;
    cursor: pointer;
  }
  .hirz-options button:hover { background: #287ad51a; }
  .hirz-dropdown:has(.hirz-generator) { max-height: calc(100vh - 16px); }
  .hirz-dropdown[data-theme=dark] { background: #161618; color: #f4f4f6; color-scheme: dark; }
  .hirz-dropdown[data-theme=dark] .hirz-dd-header { color: #65adff; border-color: #32323a; }
  .hirz-dropdown[data-theme=light] { background: white; color: #1b2a37; color-scheme: light; }
  @media (prefers-color-scheme: dark) {
    .hirz-badge {
      background: #161618;
      border-color: #2f333a;
      color: #4f9cf9;
    }
    .hirz-badge:hover {
      background: #2f81f7;
      color: #ffffff;
      border-color: #2f81f7;
    }
    .hirz-dropdown {
      background: #161618;
      border-color: #2a2a30;
      color: #f4f4f6;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
    }
    .hirz-dd-header {
      border-bottom-color: #27272c;
      color: #4f9cf9;
    }
    .hirz-dd-item {
      color: #f4f4f6;
    }
    .hirz-dd-item:hover,
    .hirz-dd-item:focus-visible {
      background: #1f2937;
    }
    .hirz-dd-user,
    .hirz-dd-empty {
      color: #9ca3af;
    }
    .hirz-dd-tag {
      background: #1f2937;
      color: #60a5fa;
    }
    .hirz-dd-bio-btn {
      background: #1f2937;
      border-color: #334155;
      color: #60a5fa;
    }
    .hirz-dd-bio-btn:hover:not(:disabled) {
      background: #2f81f7;
      border-color: #2f81f7;
      color: #ffffff;
    }
    .hirz-dd-input {
      background: #222226;
      border-color: #32323a;
      color: #f4f4f6;
    }
    .hirz-dd-input:focus {
      border-color: #2f81f7;
      background: #1c1c20;
    }
    .hirz-dd-submit {
      background: #2f81f7;
    }
  }
`;

/**
 * Isolated closed Shadow DOM inline autofill icons and account picker overlay.
 */
export function createAutofillOverlay({
  getConfig,
  generatePassword,
  fetchMatches,
  fetchCredentials,
  unlockInline,
  unlockBiometricInline,
  onAutofilled,
}) {
  let host = null;
  let shadow = null;
  let dropdown = null;
  let activeInput = null;
  let dropdownOpen = false;
  let biometricUnlockInFlight = false;
  let repositionRaf = 0;
  let badgeLabel = 'HirzPass';
  const badges = new Map(); // HTMLInputElement -> HTMLButtonElement

  function ensureMounted() {
    if (host && host.isConnected) return;
    for (const badge of badges.values()) badge.remove();
    badges.clear();
    dropdownOpen = false;
    host = document.createElement('div');
    host.setAttribute('data-hirz-host', 'overlay');
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = OVERLAY_CSS;

    dropdown = document.createElement('div');
    dropdown.className = 'hirz-dropdown';
    dropdown.hidden = true;
    dropdown.addEventListener('mousedown', event => {
      if (!(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
      }
      event.stopPropagation();
    });

    shadow.append(style, dropdown);
    (document.documentElement || document.body).appendChild(host);
  }

  function createBadgeForInput(input) {
    ensureMounted();
    const existing = badges.get(input);
    if (existing?.isConnected && existing.parentNode === shadow) return existing;
    existing?.remove();

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'hirz-badge';
    badge.setAttribute('aria-label', badgeLabel);
    badge.title = badgeLabel;
    badge.appendChild(createLockSvg(14));
    badge.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    badge.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (biometricUnlockInFlight) return;
      if (dropdownOpen && activeInput === input) {
        closeDropdown();
      } else {
        void handleBadgeClick(input, badge);
      }
    });
    badges.set(input, badge);
    shadow.appendChild(badge);
    return badge;
  }

  function positionBadge(input, badge) {
    if (!input.isConnected || !isVisibleInput(input)) {
      badge.hidden = true;
      return;
    }
    const rect = input.getBoundingClientRect();
    if (
      rect.width < 36 ||
      rect.height < 16 ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      badge.hidden = true;
      return;
    }

    const inputDir = globalThis.getComputedStyle?.(input)?.direction || 'ltr';
    const badgeLeft = inputDir === 'rtl'
      ? Math.max(4, rect.left + 6)
      : Math.min(window.innerWidth - 28, rect.right - 28);
    const badgeTop = rect.top + (rect.height - 24) / 2;

    badge.style.left = `${Math.round(badgeLeft)}px`;
    badge.style.top = `${Math.round(badgeTop)}px`;
    badge.hidden = false;
  }

  function positionElements() {
    for (const [input, badge] of badges.entries()) {
      if (!input.isConnected) {
        badge.remove();
        badges.delete(input);
        continue;
      }
      positionBadge(input, badge);
    }

    if (dropdownOpen && dropdown) {
      if (!activeInput || !activeInput.isConnected) {
        closeDropdown();
        return;
      }
      const rect = activeInput.getBoundingClientRect();
      const inputDir = globalThis.getComputedStyle?.(activeInput)?.direction || 'ltr';
      const ddWidth = 286;
      const spaceBelow = window.innerHeight - rect.bottom;
      let top = spaceBelow >= 170 ? rect.bottom + 6 : Math.max(8, rect.top - 220);
      if (dropdown.querySelector('.hirz-generator')) {
        const height = dropdown.offsetHeight;
        const preferred = spaceBelow >= height + 6 ? rect.bottom + 6 : rect.top - height - 6;
        top = Math.max(8, Math.min(window.innerHeight - height - 8, preferred));
      }
      const left = inputDir === 'rtl'
        ? Math.max(8, Math.min(window.innerWidth - ddWidth - 8, rect.right - ddWidth))
        : Math.max(8, Math.min(window.innerWidth - ddWidth - 8, rect.left));
      dropdown.style.top = `${Math.round(top)}px`;
      dropdown.style.left = `${Math.round(left)}px`;
      dropdown.hidden = false;
    }
  }

  function schedulePosition() {
    if (repositionRaf) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = 0;
      positionElements();
    });
  }

  function closeDropdown() {
    dropdownOpen = false;
    if (dropdown) {
      dropdown.hidden = true;
      dropdown.replaceChildren();
    }
  }

  function hideAll() {
    closeDropdown();
    for (const badge of badges.values()) {
      badge.hidden = true;
    }
    activeInput = null;
  }

  async function copyTotp(id, kind = 'autoCopy') {
    const result = await fetchCredentials(id, false, kind);
    if (result?.skipped) return;
    return showNotice(result?.copied ? 'content.totpCopied' : 'error.copy');
  }

  async function showNotice(key) {
    const cfg = await getConfig();
    ensureMounted();
    const notice = document.createElement('div');
    notice.className = 'hirz-notice';
    notice.dir = cfg?.dir || 'ltr';
    notice.setAttribute('role', 'status');
    notice.textContent = translate(cfg?.lang, key);
    shadow.appendChild(notice);
    setTimeout(() => notice.remove(), key === 'error.syncConflict' ? 6000 : 2200);
  }

  function eligible(result, kind) {
    if (!['copy', 'totp'].includes(kind) || !result?.matches) return result;
    return { ...result, matches: result.matches.filter(item => item.hasTotp) };
  }

  function planFor(input, kind) {
    return kind === 'copy' ? null : prepareFill(input, kind === 'generate' ? 'generated' : kind);
  }

  async function fillMatch(match, kind, plan) {
    const anchor = activeInput;
    if (!anchor?.isConnected) return;
    if (kind === 'copy') {
      closeDropdown();
      await copyTotp(match.id, kind);
      return true;
    }
    if (plan?.anchor !== anchor) return false;
    const creds = await fetchCredentials(match.id, plan.includeTotp, kind);
    if (anchor !== activeInput || !anchor.isConnected || !badges.has(anchor)) return false;
    if (creds?.invalidated) return showInvalidContext(await getConfig());
    if (!creds?.ok) return false;
    const filled = plan.apply(creds);
    closeDropdown();
    if (!filled) return false;
    if (kind === 'login' && (filled.username || filled.password)) {
      onAutofilled?.(filled.username || '', filled.password || '');
      if (match.hasTotp) await copyTotp(match.id);
    }
    return true;
  }

  async function generateAndFill(target, plan) {
    if (plan?.anchor !== target) return false;
    const result = await generatePassword({});
    const status = await fetchMatches();
    if (!status?.ok || !status.unlocked || !result?.ok || activeInput !== target) return false;
    const filled = plan.apply({ value: result.password });
    closeDropdown();
    return Boolean(filled);
  }

  function renderGeneratorAction(anchor, cfg) {
    if (!generatePassword || !generationFields(anchor).length) return;
    const lang = cfg?.lang || 'en';
    const action = document.createElement('button');
    action.className = 'hirz-dd-submit hirz-generate';
    action.type = 'button';
    action.textContent = translate(lang, 'generator.action');
    action.addEventListener('click', () => {
      if (!dropdownOpen || anchor !== activeInput || !dropdown.contains(action)) return;
      const header = dropdown.querySelector('.hirz-dd-header');
      dropdown.setAttribute('data-theme', cfg?.theme || 'system');
      const card = createGenerator({
        anchor, lang, generatePassword, close: closeDropdown, position: positionElements,
        canUse: async () => {
          const status = await fetchMatches();
          if (status?.ok && status.unlocked) return true;
          if (dropdown.contains(card) && activeInput === anchor && dropdownOpen) {
            await openDropdown(anchor, { prefetchedRes: status });
          }
          return false;
        },
        isCurrent: node => dropdownOpen && anchor === activeInput && anchor.isConnected && dropdown.contains(node),
      });
      dropdown.replaceChildren(header, card);
      positionElements();
    });
    dropdown.appendChild(action);
  }

  function renderMatchesList(res, strings, kind, plan) {
    if (!Array.isArray(res.matches) || res.matches.length === 0) {
      if (dropdown.querySelector('.hirz-generate')) return;
      const msg = document.createElement('div');
      msg.className = 'hirz-dd-empty';
      msg.textContent = strings.noMatches || 'No saved logins for this site.';
      dropdown.appendChild(msg);
      return;
    }
    const list = document.createElement('div');
    list.className = 'hirz-dd-list';
    for (const item of res.matches) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hirz-dd-item';

      const meta = document.createElement('div');
      meta.className = 'hirz-dd-meta';

      const title = document.createElement('span');
      title.className = 'hirz-dd-title';
      title.textContent = item.title || '';

      const user = document.createElement('span');
      user.className = 'hirz-dd-user';
      user.textContent = item.username || '';

      meta.append(title, user);
      btn.append(createItemBadge(item), meta);

      if (item.hasTotp) {
        const tag = document.createElement('span');
        tag.className = 'hirz-dd-tag';
        tag.textContent = '2FA';
        btn.appendChild(tag);
      }

      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (dropdownOpen && dropdown.contains(btn)) void fillMatch(item, kind, plan);
      });
      list.appendChild(btn);
    }
    dropdown.appendChild(list);
  }

  async function handlePostUnlock(strings, anchor, kind, plan) {
    const postRes = eligible(await fetchMatches(), kind);
    if (!anchor?.isConnected || activeInput !== anchor || !dropdownOpen) return false;
    if (postRes?.invalidated) return showInvalidContext(await getConfig());
    if (!postRes?.ok || !postRes.unlocked) return false;
    if (dropdown.querySelector('.hirz-generator')) return false;
    if (kind === 'generate') return generateAndFill(anchor, plan);
    const action = dropdown.querySelector('.hirz-generate');
    if (!action && Array.isArray(postRes.matches) && postRes.matches.length === 1) {
      return fillMatch(postRes.matches[0], kind, plan);
    }
    const header = dropdown.querySelector('.hirz-dd-header');
    dropdown.replaceChildren();
    if (header) dropdown.appendChild(header);
    if (action) dropdown.appendChild(action);
    renderMatchesList(postRes, strings, kind, plan);
    positionElements();
    return true;
  }

  function runWithBiometricTimeout(promise, timeoutMs = 35_000) {
    let timerId = 0;
    const timeoutPromise = new Promise(resolve => {
      timerId = setTimeout(() => resolve({ ok: false, errorKey: 'passkey.canceled' }), timeoutMs);
    });
    return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
      clearTimeout(timerId);
    });
  }

  function renderLockedUnlockUi(res, strings, options = {}) {
    const anchor = activeInput;
    const wrap = document.createElement('div');
    wrap.className = 'hirz-dd-unlock';

    const errorEl = document.createElement('div');
    errorEl.className = 'hirz-dd-error';
    if (options.initialError) {
      errorEl.textContent = options.initialError;
      errorEl.hidden = false;
    } else {
      errorEl.hidden = true;
    }

    let bioBtn = null;
    if (res?.biometricEnabled && unlockBiometricInline && !options.hideBiometricButton) {
      bioBtn = document.createElement('button');
      bioBtn.type = 'button';
      bioBtn.className = 'hirz-dd-bio-btn';
      bioBtn.textContent = strings.unlockBiometric || 'Unlock with Biometrics';
      wrap.appendChild(bioBtn);
    }

    const form = document.createElement('form');
    form.className = 'hirz-dd-form';

    const passInput = document.createElement('input');
    passInput.type = 'password';
    passInput.className = 'hirz-dd-input';
    passInput.placeholder = strings.masterPlaceholder || 'Master password';
    passInput.autocomplete = 'current-password';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'hirz-dd-submit';
    submitBtn.textContent = strings.unlockBtn || 'Unlock';

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'hirz-dd-eye';
    const showMaster = visible => {
      passInput.type = visible ? 'text' : 'password';
      eye.replaceChildren(createEyeSvg(visible ? EYE_CLOSED : EYE_OPEN));
      eye.setAttribute('aria-pressed', String(visible));
      eye.setAttribute('aria-label', (visible ? strings.hidePassword : strings.showPassword) || (visible ? 'Hide password' : 'Show password'));
    };
    eye.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      showMaster(passInput.type === 'password');
    });
    showMaster(false);
    const secret = document.createElement('div');
    secret.className = 'hirz-dd-secret';
    secret.append(passInput, eye);

    form.append(secret, submitBtn);
    wrap.append(form, errorEl);
    dropdown.appendChild(wrap);

    const setBusy = busy => {
      if (bioBtn) {
        bioBtn.disabled = busy;
        bioBtn.textContent = busy
          ? (strings.unlocking || 'Unlocking…')
          : (strings.unlockBiometric || 'Unlock with Biometrics');
      }
      submitBtn.disabled = busy;
      passInput.disabled = busy;
      submitBtn.textContent = busy ? (strings.unlocking || 'Unlocking…') : (strings.unlockBtn || 'Unlock');
    };

    if (bioBtn) {
      bioBtn.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        errorEl.hidden = true;
        setBusy(true);
        try {
          const bioRes = await runWithBiometricTimeout(unlockBiometricInline());
          if (bioRes?.invalidated) return showInvalidContext(await getConfig());
          if (bioRes?.ok) {
            await handlePostUnlock(strings, anchor, options.kind, options.plan);
            return;
          }
          errorEl.textContent = resolveBiometricFallbackMessage(bioRes, strings);
          errorEl.hidden = false;
        } finally {
          setBusy(false);
        }
      });
    }

    form.addEventListener('submit', async event => {
      event.preventDefault();
      event.stopPropagation();
      const masterPassword = passInput.value;
      passInput.value = '';
      showMaster(false);
      if (!masterPassword || !unlockInline) return;
      errorEl.hidden = true;
      setBusy(true);
      try {
        const unlockRes = await unlockInline(masterPassword);
        if (unlockRes?.invalidated) return showInvalidContext(await getConfig());
        if (unlockRes?.ok) {
          await handlePostUnlock(strings, anchor, options.kind, options.plan);
          return;
        }
        errorEl.textContent = strings.wrongMaster || 'Incorrect master password.';
        errorEl.hidden = false;
        passInput.focus();
      } finally {
        setBusy(false);
      }
    });

    if (options.initialError || !bioBtn) {
      queueMicrotask(() => { if (passInput.isConnected) passInput.focus(); });
    }
  }

  function resolveBiometricFallbackMessage(bioRes, strings) {
    if (bioRes?.errorKey === 'passkey.windowsBusy') return strings.biometricBusy;
    if (bioRes?.errorKey === 'passkey.timeout') return strings.biometricTimeout;
    if (bioRes?.nativeUnavailable) {
      return (
        strings.nativeUnavailableFallback ||
        strings.biometricFailedFallback ||
        strings.biometricFailed ||
        'Windows Hello desktop helper is unavailable. Enter your master password to unlock.'
      );
    }
    if (bioRes?.errorKey === 'passkey.canceled') {
      return (
        strings.biometricCanceledFallback ||
        strings.biometricCanceled ||
        'Windows Hello was canceled. Enter your master password to unlock.'
      );
    }
    return (
      strings.biometricFailedFallback ||
      strings.biometricFailed ||
      'Biometric unlock failed. Enter your master password to unlock.'
    );
  }

  function renderDropdownHeader(dir, strings) {
    if (strings.autofillLabel) {
      badgeLabel = strings.autofillLabel;
      for (const badge of badges.values()) {
        badge.setAttribute('aria-label', badgeLabel);
        badge.title = badgeLabel;
      }
    }

    dropdown.replaceChildren();
    dropdown.removeAttribute('data-theme');
    dropdown.dir = dir;

    const header = document.createElement('div');
    header.className = 'hirz-dd-header';
    const brand = document.createElement('span');
    brand.className = 'hirz-dd-brand';
    brand.append(createLockSvg(13), document.createTextNode('HirzPass'));
    header.appendChild(brand);
    dropdown.appendChild(header);
  }

  function showInvalidContext(cfg) {
    const lang = cfg?.lang || (navigator.language?.startsWith('ar') ? 'ar' : 'en');
    renderDropdownHeader(lang === 'ar' ? 'rtl' : 'ltr', cfg?.strings || {});
    const notice = document.createElement('p');
    notice.setAttribute('role', 'alert');
    notice.textContent = translate(lang, 'content.contextInvalid');
    dropdown.appendChild(notice);
    dropdownOpen = true;
    positionElements();
  }

  async function openDropdown(targetInput, options = {}) {
    if (targetInput) activeInput = targetInput;
    if (!activeInput) return;
    ensureMounted();
    createBadgeForInput(activeInput);
    const kind = options.kind || (classifyInput(activeInput) === 'totp' ? 'totp' : 'login');
    const plan = 'plan' in options ? options.plan : planFor(activeInput, kind);

    const [cfg, res] = await Promise.all([
      options.prefetchedCfg ? Promise.resolve(options.prefetchedCfg) : getConfig(),
      options.prefetchedRes ? Promise.resolve(options.prefetchedRes) : fetchMatches(),
    ]);
    if (targetInput && (activeInput !== targetInput || !targetInput.isConnected)) return;
    if (cfg?.invalidated || res?.invalidated) return showInvalidContext(cfg);
    const strings = cfg?.strings || {};
    const dir = cfg?.dir === 'rtl' ? 'rtl' : 'ltr';
    renderDropdownHeader(dir, strings);
    if (kind === 'login') renderGeneratorAction(activeInput, cfg);

    if (!res?.ok || !res.unlocked) {
      renderLockedUnlockUi(res, strings, { ...options, kind, plan });
    } else {
      renderMatchesList(eligible(res, kind), strings, kind, plan);
    }

    dropdownOpen = true;
    positionElements();
  }

  async function handleBadgeClick(input, badge, options = {}) {
    if (biometricUnlockInFlight || !input.isConnected) return;
    activeInput = input;
    ensureMounted();
    const current = () => input === activeInput && input.isConnected && badge.isConnected &&
      badges.get(input) === badge && badge.parentNode === shadow && host?.isConnected;
    if (!current()) return;
    biometricUnlockInFlight = true;
    badge.classList.add('is-loading');
    badge.disabled = true;
    badge.setAttribute('aria-busy', 'true');
    try {
      const kind = options.kind || (classifyInput(input) === 'totp' ? 'totp' : 'login');
      const plan = 'plan' in options ? options.plan : planFor(input, kind);
      const [cfg, raw] = await Promise.all([getConfig(), options.prefetchedRes ?? fetchMatches(true)]);
      const res = eligible(raw, kind);
      if (!current()) return;
      const prefetched = { kind, plan, prefetchedCfg: cfg, prefetchedRes: res };
      if (cfg?.invalidated || res?.invalidated) return showInvalidContext(cfg);
      if (res?.ok && res.unlocked && kind === 'totp' && res.matches?.length === 1) {
        return await fillMatch(res.matches[0], kind, plan);
      }
      if (!res?.ok || res.unlocked || !res.biometricEnabled || res.biometricProvider !== 'native' ||
          !res.nativeBiometricReady || !unlockBiometricInline) {
        return await openDropdown(input, prefetched);
      }
      closeDropdown();
      const bioRes = await runWithBiometricTimeout(unlockBiometricInline());
      if (!current()) return;
      if (bioRes?.invalidated) return showInvalidContext(cfg);
      if (bioRes?.ok) {
        const postRes = eligible(await fetchMatches(), kind);
        if (!current()) return;
        if (postRes?.invalidated) return showInvalidContext(cfg);
        if (postRes?.ok && postRes.unlocked) {
          if (kind === 'generate') return await generateAndFill(input, plan);
          if (postRes.matches?.length === 1 && (kind !== 'login' || !generationFields(input).length)) {
            return await fillMatch(postRes.matches[0], kind, plan);
          }
          return await openDropdown(input, { ...prefetched, prefetchedRes: postRes });
        }
      }
      await openDropdown(input, {
        ...prefetched,
        initialError: resolveBiometricFallbackMessage(bioRes, cfg?.strings || {}),
        hideBiometricButton: Boolean(bioRes?.nativeUnavailable),
      });
    } finally {
      biometricUnlockInFlight = false;
      badge.classList.remove('is-loading');
      badge.disabled = false;
      badge.removeAttribute('aria-busy');
    }
  }

  function syncInputs(entries) {
    const activeSet = new Set(entries.map(entry => entry.input));
    // Where the owner asked for it, it stays until they go on.
    const known = new Map();
    const offered = new Set(entries.filter(({ input, kind }) => input === activeInput || !kind || offersLogin(input, known))
      .map(entry => entry.input));
    for (const [input, badge] of badges.entries()) {
      if (!offered.has(input)) {
        badge.remove();
        badges.delete(input);
      }
    }
    if (activeInput && !activeSet.has(activeInput)) {
      activeInput = null;
      closeDropdown();
    }
    for (const input of offered) createBadgeForInput(input);
    if (entries.length > 0) {
      const cfg = getConfig();
      if (cfg && typeof cfg.then === 'function') {
        void cfg.then(resolved => {
          if (resolved?.strings?.autofillLabel) {
            badgeLabel = resolved.strings.autofillLabel;
            for (const badge of badges.values()) {
              badge.setAttribute('aria-label', badgeLabel);
              badge.title = badgeLabel;
            }
          }
        });
      }
    }
    positionElements();
  }

  function attachToInput(input) {
    if (!input) return;
    if (input !== activeInput && dropdownOpen) closeDropdown();
    activeInput = input;
    createBadgeForInput(input);
    positionElements();
  }

  function onDocumentFocusIn(event) {
    const target = event.composedPath?.()[0] ?? event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (offersLogin(target) || target === activeInput && classifyInput(target)) {
      attachToInput(target);
    } else {
      activeInput = null;
      closeDropdown();
    }
  }

  function onDocumentPointerDown(event) {
    if (!host) return;
    const target = event.composedPath?.()[0] ?? event.target;
    if (target === host || event.target === host) return;
    if (dropdownOpen && dropdown?.contains?.(target)) return;
    if (target instanceof HTMLInputElement && target === activeInput) return;
    closeDropdown();
  }

  function onDocumentKeyDown(event) {
    if (event.key === 'Escape' && dropdownOpen) {
      closeDropdown();
    }
  }

  document.addEventListener('focusin', onDocumentFocusIn, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onDocumentKeyDown, true);
  window.addEventListener('scroll', schedulePosition, true);
  window.addEventListener('resize', schedulePosition, { passive: true });

  return {
    syncInputs,
    attachToInput,
    openDropdown,
    closeDropdown,
    hideAll,
    copyTotp,
    showNotice,
    async quickFill(preferredInput, requestedKind) {
      const target = preferredInput || activeInput || document.activeElement;
      const validTarget = target instanceof HTMLInputElement && (badges.has(target) || classifyInput(target))
        ? target
        : null;
      if (!validTarget || biometricUnlockInFlight) return false;
      const kind = requestedKind || (classifyInput(target) === 'totp' ? 'totp' : 'login');
      attachToInput(validTarget);
      const plan = planFor(target, kind);
      if (kind !== 'copy' && !plan) return false;
      const res = eligible(await fetchMatches(true), kind);
      if (validTarget !== activeInput || !validTarget.isConnected) return false;
      if (res?.ok && res.unlocked && kind === 'generate') return generateAndFill(target, plan);
      if (res?.ok && res.unlocked && res.matches?.length === 1) {
        return Boolean(await fillMatch(res.matches[0], kind, plan));
      }
      const badge = badges.get(validTarget);
      if (res?.ok && !res.unlocked && badge) {
        await handleBadgeClick(validTarget, badge, { prefetchedRes: res, kind, plan });
        return true;
      }
      await openDropdown(validTarget, { prefetchedRes: res, kind, plan });
      return true;
    },
    destroy() {
      closeDropdown();
      if (repositionRaf) window.cancelAnimationFrame?.(repositionRaf);
      document.removeEventListener('focusin', onDocumentFocusIn, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      document.removeEventListener('keydown', onDocumentKeyDown, true);
      window.removeEventListener('scroll', schedulePosition, true);
      window.removeEventListener('resize', schedulePosition);
      badges.clear();
      host?.remove();
      host = null;
    },
  };
}
