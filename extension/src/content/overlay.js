import { classifyInput, findRelatedFields, isVisibleInput, setNativeInputValue } from './detector.js';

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
  }
`;

/**
 * Isolated closed Shadow DOM inline autofill icons and account picker overlay.
 */
export function createAutofillOverlay({
  getConfig,
  fetchMatches,
  fetchCredentials,
  requestUnlockAndFill,
  onAutofilled,
}) {
  let host = null;
  let shadow = null;
  let dropdown = null;
  let activeInput = null;
  let dropdownOpen = false;
  let repositionRaf = 0;
  let badgeLabel = 'HirzPass';
  const badges = new Map(); // HTMLInputElement -> HTMLButtonElement

  function ensureMounted() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.setAttribute('data-hirz-host', 'overlay');
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = OVERLAY_CSS;

    dropdown = document.createElement('div');
    dropdown.className = 'hirz-dropdown';
    dropdown.hidden = true;
    dropdown.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
    });

    shadow.append(style, dropdown);
    (document.documentElement || document.body).appendChild(host);
  }

  function createBadgeForInput(input) {
    ensureMounted();
    if (badges.has(input)) return badges.get(input);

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
      if (dropdownOpen && activeInput === input) {
        closeDropdown();
      } else {
        void openDropdown(input);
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
      const top = spaceBelow >= 170
        ? rect.bottom + 6
        : Math.max(8, rect.top - 220);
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

  async function fillMatch(match) {
    if (!activeInput) return;
    const fields = findRelatedFields(activeInput);
    const anchorKind = classifyInput(activeInput);
    const includeTotp = Boolean(fields.totpInput || anchorKind === 'totp');
    const creds = await fetchCredentials(match.id, includeTotp);
    if (!creds?.ok) return;

    let filledUser = '';
    let filledPass = '';

    if (anchorKind === 'totp' && fields.totpInput && creds.totpCode) {
      setNativeInputValue(fields.totpInput, creds.totpCode);
    } else {
      if (fields.usernameInput && creds.username) {
        setNativeInputValue(fields.usernameInput, creds.username);
        filledUser = creds.username;
      }
      if (fields.passwordInput && creds.password) {
        setNativeInputValue(fields.passwordInput, creds.password);
        filledPass = creds.password;
      }
      if (fields.totpInput && creds.totpCode) {
        setNativeInputValue(fields.totpInput, creds.totpCode);
      }
    }

    onAutofilled?.(filledUser, filledPass);
    closeDropdown();
  }

  async function openDropdown(targetInput) {
    if (targetInput) activeInput = targetInput;
    if (!activeInput) return;
    ensureMounted();
    createBadgeForInput(activeInput);

    const [cfg, res] = await Promise.all([getConfig(), fetchMatches()]);
    if (!res?.ok || !res.unlocked) {
      const unlockRes = await requestUnlockAndFill?.();
      if (unlockRes?.openedPopup) {
        closeDropdown();
        return;
      }
    }
    const strings = cfg?.strings || {};
    const dir = cfg?.dir === 'rtl' ? 'rtl' : 'ltr';
    if (strings.autofillLabel) {
      badgeLabel = strings.autofillLabel;
      for (const badge of badges.values()) {
        badge.setAttribute('aria-label', badgeLabel);
        badge.title = badgeLabel;
      }
    }

    dropdown.replaceChildren();
    dropdown.dir = dir;

    const header = document.createElement('div');
    header.className = 'hirz-dd-header';
    const brand = document.createElement('span');
    brand.className = 'hirz-dd-brand';
    brand.append(createLockSvg(13), document.createTextNode('HirzPass'));
    header.appendChild(brand);
    dropdown.appendChild(header);

    if (!res?.ok || !res.unlocked) {
      const msg = document.createElement('div');
      msg.className = 'hirz-dd-empty';
      msg.textContent = strings.lockedPrompt || 'Vault is locked. Open HirzPass to unlock.';
      dropdown.appendChild(msg);
    } else if (!Array.isArray(res.matches) || res.matches.length === 0) {
      const msg = document.createElement('div');
      msg.className = 'hirz-dd-empty';
      msg.textContent = strings.noMatches || 'No saved logins for this site.';
      dropdown.appendChild(msg);
    } else {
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
        btn.appendChild(meta);

        if (item.hasTotp) {
          const tag = document.createElement('span');
          tag.className = 'hirz-dd-tag';
          tag.textContent = '2FA';
          btn.appendChild(tag);
        }

        btn.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          void fillMatch(item);
        });
        list.appendChild(btn);
      }
      dropdown.appendChild(list);
    }

    dropdownOpen = true;
    positionElements();
  }

  function syncInputs(entries) {
    const activeSet = new Set(entries.map(entry => entry.input));
    for (const [input, badge] of badges.entries()) {
      if (!activeSet.has(input)) {
        badge.remove();
        badges.delete(input);
      }
    }
    for (const entry of entries) {
      createBadgeForInput(entry.input);
    }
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
    activeInput = input;
    createBadgeForInput(input);
    positionElements();
  }

  function onDocumentFocusIn(event) {
    const target = event.composedPath?.()[0] ?? event.target;
    if (target instanceof HTMLInputElement && (badges.has(target) || classifyInput(target))) {
      attachToInput(target);
    }
  }

  function onDocumentPointerDown(event) {
    if (!host) return;
    const target = event.composedPath?.()[0] ?? event.target;
    if (event.target === host || target === host) return;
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
    async quickFill(preferredInput) {
      const target = preferredInput || activeInput || document.activeElement;
      const validTarget = target instanceof HTMLInputElement && (badges.has(target) || classifyInput(target))
        ? target
        : null;
      if (!validTarget) return false;
      attachToInput(validTarget);
      const res = await fetchMatches();
      if (!res?.ok || !res.unlocked) {
        const unlockRes = await requestUnlockAndFill?.();
        if (unlockRes?.openedPopup) {
          closeDropdown();
          return true;
        }
      }
      if (res?.ok && res.unlocked && res.matches?.length === 1) {
        await fillMatch(res.matches[0]);
        return true;
      }
      await openDropdown(validTarget);
      return true;
    },
    destroy() {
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
