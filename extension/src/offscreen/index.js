export function clearSystemClipboard(options) {
  return writeSystemClipboard({ ...options, code: '' });
}

export async function writeSystemClipboard({
  code = '',
  nav = globalThis.navigator,
  doc = globalThis.document,
} = {}) {
  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(code);
      return true;
    }
  } catch {
    // Fall back to execCommand copy below when clipboard API rejects without focus.
  }

  if (!doc?.createElement || !doc?.body) return false;
  const area = doc.createElement('textarea');
  area.value = code || ' ';
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  doc.body.appendChild(area);
  try {
    area.focus();
    area.select();
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    area.value = '';
    area.remove();
  }
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) {
      return false;
    }
    if (message?.action !== 'hirz:writeClipboardOffscreen') {
      return false;
    }
    const code = message.code ?? '';
    if (sender.tab || (code !== '' && !/^\d{6,8}$/.test(code))) return false;
    writeSystemClipboard({ code })
      .then(written => sendResponse({ ok: true, written }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  });
}
