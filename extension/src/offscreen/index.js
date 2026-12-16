export async function clearSystemClipboard({
  nav = globalThis.navigator,
  doc = globalThis.document,
} = {}) {
  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText('');
      return true;
    }
  } catch {
    // Fall back to execCommand copy below when clipboard API rejects without focus.
  }

  if (!doc?.createElement || !doc?.body) return false;
  const area = doc.createElement('textarea');
  area.value = ' ';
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
    if (message?.action !== 'hirz:clearClipboardOffscreen') {
      return false;
    }
    clearSystemClipboard()
      .then(cleared => sendResponse({ ok: true, cleared }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  });
}
