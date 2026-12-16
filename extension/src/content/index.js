import { classifyInput, findRelatedFields, getDeepActiveElement, observeLoginFields, scanLoginInputs, setNativeInputValue } from './detector.js';
import { createAutofillOverlay } from './overlay.js';
import { createSaveBanner } from './save-banner.js';
import { createSaveDetector } from './save-detector.js';

function sendRuntimeMessage(action, payload = {}) {
  if (typeof chrome === 'undefined' || !chrome?.runtime?.sendMessage) {
    return Promise.resolve({ ok: false });
  }
  try {
    return chrome.runtime.sendMessage({ action, ...payload }).catch(() => ({ ok: false }));
  } catch {
    return Promise.resolve({ ok: false });
  }
}

function pickPreferredInput(entries, currentPreferred) {
  if (currentPreferred && currentPreferred.isConnected && entries.some(e => e.input === currentPreferred)) {
    return currentPreferred;
  }
  return entries.find(e => e.kind === 'password')?.input
    || entries.find(e => e.kind === 'username')?.input
    || entries.find(e => e.kind === 'totp')?.input
    || null;
}

function initContentScript() {
  if (globalThis.__hirzContentInitialized) return;
  globalThis.__hirzContentInitialized = true;

  let lastPreferredInput = null;

  async function getConfig() {
    const res = await sendRuntimeMessage('hirz:getContentConfig');
    if (res?.ok) {
      return res;
    }
    return { lang: 'en', dir: 'ltr', strings: {} };
  }

  const saveBanner = createSaveBanner({
    onConfirm: async ({ candidateId }) => {
      await sendRuntimeMessage('hirz:confirmPendingSave', { candidateId });
    },
    onDismiss: async () => {
      await sendRuntimeMessage('hirz:dismissPendingSave');
    },
  });

  const saveDetector = createSaveDetector({
    onCapture: async ({ username, password }) => {
      const res = await sendRuntimeMessage('hirz:reportCapturedCredentials', { username, password });
      if (!res?.ok || (res.mode !== 'save' && res.mode !== 'update')) return;
      const cfg = await getConfig();
      saveBanner.show({
        mode: res.mode,
        domain: res.domain || location.hostname,
        username: res.username || username,
        candidateId: res.candidateId || null,
        dir: cfg.dir,
        strings: cfg.strings,
      });
    },
  });

  const overlay = createAutofillOverlay({
    getConfig,
    fetchMatches: () => sendRuntimeMessage('hirz:getMatchesForTab'),
    fetchCredentials: (id, includeTotp) => sendRuntimeMessage('hirz:getFillCredentials', { id, includeTotp }),
    unlockInline: masterPassword => sendRuntimeMessage('hirz:unlockInline', { masterPassword }),
    unlockBiometricInline: () => sendRuntimeMessage('hirz:unlockBiometricInline'),
    onAutofilled: (username, password) => {
      saveDetector.markAutofilled(username, password);
    },
  });

  observeLoginFields(entries => {
    overlay.syncInputs(entries);
    const active = getDeepActiveElement(document);
    if (active instanceof HTMLInputElement && entries.some(e => e.input === active)) {
      lastPreferredInput = active;
      overlay.attachToInput(active);
      return;
    }
    lastPreferredInput = pickPreferredInput(entries, lastPreferredInput);
  });

  document.addEventListener('focusin', event => {
    const target = event.composedPath?.()[0] ?? event.target;
    if (target instanceof HTMLInputElement && classifyInput(target)) {
      lastPreferredInput = target;
    }
  }, true);

  async function showPendingSaveIfPresent() {
    const res = await sendRuntimeMessage('hirz:getPendingSave');
    if (!res?.ok || !res.pending) return;
    const cfg = await getConfig();
    saveBanner.show({
      mode: res.pending.mode,
      domain: res.pending.domain || location.hostname,
      username: res.pending.username || '',
      candidateId: res.pending.candidateId || null,
      dir: cfg.dir,
      strings: cfg.strings,
    });
  }

  void showPendingSaveIfPresent();

  if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) {
        return false;
      }

      if (message?.action === 'hirz:quickFill') {
        const scanned = scanLoginInputs(document);
        overlay.syncInputs(scanned);
        const target = pickPreferredInput(scanned, lastPreferredInput);
        overlay.quickFill(target)
          .then(ok => sendResponse({ ok }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      if (message?.action === 'hirz:fillFromPopup') {
        const scanned = scanLoginInputs(document);
        const anchor = pickPreferredInput(scanned, lastPreferredInput);

        if (!anchor) {
          sendResponse({ ok: false, errorKey: 'autofill.noFields' });
          return false;
        }

        const fields = findRelatedFields(anchor);
        if (message.kind === 'generated' && typeof message.value === 'string') {
          const target = fields.passwordInput || anchor;
          setNativeInputValue(target, message.value);
          sendResponse({ ok: true });
          return false;
        }

        if (message.kind === 'totp' && typeof message.totpCode === 'string') {
          const target = fields.totpInput || anchor;
          setNativeInputValue(target, message.totpCode);
          sendResponse({ ok: true });
          return false;
        }

        if (message.kind === 'login') {
          let filledUser = '';
          let filledPass = '';
          if (fields.usernameInput && typeof message.username === 'string' && message.username) {
            setNativeInputValue(fields.usernameInput, message.username);
            filledUser = message.username;
          }
          if (fields.passwordInput && typeof message.password === 'string' && message.password) {
            setNativeInputValue(fields.passwordInput, message.password);
            filledPass = message.password;
          }
          if (fields.totpInput && typeof message.totpCode === 'string' && message.totpCode) {
            setNativeInputValue(fields.totpInput, message.totpCode);
          }
          saveDetector.markAutofilled(filledUser, filledPass);
          sendResponse({ ok: Boolean(filledUser || filledPass || message.totpCode) });
          return false;
        }

        sendResponse({ ok: false });
        return false;
      }

      return false;
    });
  }
}

initContentScript();
