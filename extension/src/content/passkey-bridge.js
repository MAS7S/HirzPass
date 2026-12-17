function showPrompt(token, dismiss) {
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  const dialog = document.createElement('dialog');
  const frame = document.createElement('iframe');
  frame.title = 'HirzPass';
  frame.src = chrome.runtime.getURL('passkey.html') + '#' + token;
  frame.referrerPolicy = 'no-referrer';
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    ':host{all:initial!important}dialog{padding:0;border:none;border-radius:20px;background:transparent;' +
    'box-shadow:0 25px 90px #08172750;overflow:hidden;max-width:94vw;max-height:94vh}' +
    'dialog::backdrop{background:rgb(11 26 44 / 48%)}' +
    'iframe{display:block;width:min(380px,94vw);height:min(350px,94vh);border:none}'
  );
  root.adoptedStyleSheets = [sheet];
  dialog.append(frame);
  root.append(dialog);
  document.documentElement.append(host);
  dialog.addEventListener('cancel', dismiss);
  dialog.addEventListener('click', event => {
    if (event.isTrusted && event.target === dialog) dismiss();
  });
  try { dialog.showModal(); } catch (error) { host.remove(); throw error; }
  return () => {
    dialog.close();
    host.remove();
  };
}

function bridge() {
  if (!window.isSecureContext || window.top !== window) return;
  const { port1, port2 } = new MessageChannel();
  const token = crypto.randomUUID();
  const send = data => port1.postMessage({ ...data, token });
  let active;
  function configure(prefs) {
    const enabled = prefs?.passkeysEnabled !== false;
    send({ enabled });
    if (!enabled) active?.finish({ fallback: true });
  }
  window.postMessage({ kind: 'hirz:channel', token }, location.origin, [port2]);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes['hirz:prefs']) configure(changes['hirz:prefs'].newValue);
  });
  chrome.storage.local.get('hirz:prefs').then(result => configure(result['hirz:prefs']))
    .catch(() => configure({ passkeysEnabled: false }));

  port1.onmessage = ({ data }) => {
    if (!data || data.token !== token || typeof data.id !== 'string') return;
    const { id, method, options } = data;
    if (data.cancel) {
      if (active?.id === id) active.finish();
      return;
    }
    if (active || document.visibilityState !== 'visible') {
      send({ id, error: 'NotAllowedError' });
      return;
    }
    let port;
    let remove;
    let heartbeat;
    let watchdog;
    function finish(result) {
      if (active?.id !== id) return;
      active = undefined;
      clearInterval(heartbeat);
      clearTimeout(watchdog);
      remove?.();
      port?.disconnect();
      if (result) send({ id, ...result });
    }
    const dismiss = () => finish({ error: 'NotAllowedError' });
    active = { id, finish };
    try {
      port = chrome.runtime.connect({ name: 'hirz:passkey' });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish(remove ? { error: 'NotAllowedError' } : { fallback: true });
      });
      port.onMessage.addListener(result => {
        if (active?.id !== id) return;
        if (!result.show) return finish(result);
        try {
          remove = showPrompt(result.show, dismiss);
          // Keep the MV3 worker alive only while a user decision is pending.
          heartbeat = setInterval(() => port.postMessage({ waiting: true }), 20_000);
        } catch { finish({ fallback: true }); }
      });
      watchdog = setTimeout(dismiss, 300_000);
      port.postMessage({ method, options });
    } catch { finish({ fallback: true }); }
  };
  window.addEventListener('pagehide', () => active?.finish());
}

bridge();
