const SVG_NS = 'http://www.w3.org/2000/svg';

function createShieldSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z');
  svg.appendChild(path);
  return svg;
}

const BANNER_CSS = `
  :host {
    all: initial;
    position: fixed;
    top: 14px;
    right: 14px;
    z-index: 2147483647;
    font-family: Inter, "Segoe UI", system-ui, sans-serif;
  }
  :host([data-dir="rtl"]) {
    right: auto;
    left: 14px;
    font-family: "Noto Sans Arabic", "Segoe UI", Tahoma, system-ui, sans-serif;
  }
  * {
    box-sizing: border-box;
  }
  .hirz-banner {
    width: 340px;
    max-width: calc(100vw - 24px);
    border-radius: 14px;
    border: 1px solid #d7e2ed;
    background: #ffffff;
    color: #1b2a37;
    box-shadow: 0 16px 40px rgba(15, 23, 42, 0.22);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    font-size: 13px;
    line-height: 1.45;
  }
  .hirz-banner-top {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .hirz-banner-icon {
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: #edf6ff;
    color: #125799;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .hirz-banner-text {
    flex: 1;
    min-width: 0;
  }
  .hirz-banner-title {
    font-weight: 700;
    font-size: 13.5px;
    margin-bottom: 2px;
  }
  .hirz-banner-sub {
    font-size: 12px;
    color: #5e6d7b;
    word-break: break-word;
  }
  .hirz-banner-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }
  .hirz-btn {
    border: 0;
    border-radius: 8px;
    height: 32px;
    padding: 0 13px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 650;
    cursor: pointer;
  }
  .hirz-btn-secondary {
    background: #f3f6f9;
    color: #1b2a37;
    border: 1px solid #dce4ec;
  }
  .hirz-btn-secondary:hover {
    background: #e7eef5;
  }
  .hirz-btn-primary {
    background: #125799;
    color: #ffffff;
  }
  .hirz-btn-primary:hover {
    background: #0b4380;
  }
  .hirz-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  @media (prefers-color-scheme: dark) {
    .hirz-banner {
      background: #161618;
      border-color: #2b2b32;
      color: #f4f4f6;
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.6);
    }
    .hirz-banner-icon {
      background: #1f2937;
      color: #60a5fa;
    }
    .hirz-banner-sub {
      color: #9ca3af;
    }
    .hirz-btn-secondary {
      background: #222226;
      border-color: #32323a;
      color: #f4f4f6;
    }
    .hirz-btn-primary {
      background: #2f81f7;
    }
    .hirz-btn-primary:hover {
      background: #1f6feb;
    }
  }
`;

/**
 * Isolated closed Shadow DOM floating top banner proposing Save or Update in HirzPass.
 */
export function createSaveBanner({ onConfirm, onDismiss }) {
  let host = null;
  let shadow = null;
  let autoHideTimer = null;

  function hide() {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
    host?.remove();
    host = null;
    shadow = null;
  }

  function show({ mode, domain, username, candidateId, dir = 'ltr', strings = {} }) {
    hide();
    host = document.createElement('div');
    host.setAttribute('data-hirz-host', 'save-banner');
    if (dir === 'rtl') host.setAttribute('data-dir', 'rtl');
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = BANNER_CSS;

    const card = document.createElement('div');
    card.className = 'hirz-banner';
    card.dir = dir === 'rtl' ? 'rtl' : 'ltr';
    card.setAttribute('role', 'dialog');

    const top = document.createElement('div');
    top.className = 'hirz-banner-top';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'hirz-banner-icon';
    iconWrap.appendChild(createShieldSvg());

    const textWrap = document.createElement('div');
    textWrap.className = 'hirz-banner-text';

    const titleEl = document.createElement('div');
    titleEl.className = 'hirz-banner-title';
    titleEl.textContent = mode === 'update'
      ? (strings.updateTitle || 'Update password in HirzPass?')
      : (strings.saveTitle || 'Save login to HirzPass?');

    const subEl = document.createElement('div');
    subEl.className = 'hirz-banner-sub';
    subEl.textContent = username ? `${domain} · ${username}` : domain;

    textWrap.append(titleEl, subEl);
    top.append(iconWrap, textWrap);

    const actions = document.createElement('div');
    actions.className = 'hirz-banner-actions';

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'hirz-btn hirz-btn-secondary';
    dismissBtn.textContent = strings.dismissBtn || 'Not now';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'hirz-btn hirz-btn-primary';
    saveBtn.textContent = mode === 'update'
      ? (strings.updateBtn || 'Update')
      : (strings.saveBtn || 'Save');

    dismissBtn.addEventListener('click', () => {
      hide();
      void onDismiss?.();
    });

    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      dismissBtn.disabled = true;
      try {
        await onConfirm?.({ candidateId });
      } finally {
        hide();
      }
    });

    actions.append(dismissBtn, saveBtn);
    card.append(top, actions);
    shadow.append(style, card);
    (document.documentElement || document.body).appendChild(host);

    autoHideTimer = setTimeout(() => {
      hide();
    }, 30_000);
  }

  return { show, hide };
}
