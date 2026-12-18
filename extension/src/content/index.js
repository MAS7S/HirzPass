import { classifyInput, findRelatedFields, getDeepActiveElement, isGenericUsernameCandidate, isVisibleInput, observeLoginFields, scanLoginInputs, setNativeInputValue } from './detector.js';
import { createAutofillOverlay } from './overlay.js';
import { createSaveBanner } from './save-banner.js';
import { createSaveDetector } from './save-detector.js';

export async function sendRuntimeMessage(action, payload = {}) {
  const read = ['hirz:getContentConfig', 'hirz:getMatchesForTab', 'hirz:getPendingSave'].includes(action);
  for (let attempt = 0; ; attempt++) {
    try {
      if (!globalThis.chrome?.runtime?.id) return { ok: false, invalidated: true };
      const result = await chrome.runtime.sendMessage({ action, ...payload });
      if (result != null) return result;
    } catch (error) {
      if (/context invalidated/i.test(error?.message)) return { ok: false, invalidated: true };
    }
    if (!read || attempt) return { ok: false };
    await new Promise(resolve => setTimeout(resolve, 100));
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
  let contextInput = null;
  document.addEventListener('contextmenu', event => {
    if (!event.isTrusted) return;
    const input = event.composedPath()[0];
    contextInput = input instanceof HTMLInputElement ? input : null;
  }, true);

  let lastConfig;
  async function getConfig() {
    const res = await sendRuntimeMessage('hirz:getContentConfig');
    if (res?.ok) {
      lastConfig = res;
      return res;
    }
    return { ...lastConfig, invalidated: res.invalidated };
  }

  const saveBanner = createSaveBanner({
    onConfirm: async ({ candidateId }) => {
      const result = await sendRuntimeMessage('hirz:confirmPendingSave', { candidateId });
      if (result?.errorKey === 'error.syncConflict') await overlay.showNotice(result.errorKey);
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
    generatePassword: options => sendRuntimeMessage('hirz:generatePassword', options),
    fetchMatches: (explicit = false) => sendRuntimeMessage('hirz:getMatchesForTab', { explicit }),
    fetchCredentials: (id, includeTotp, kind) => sendRuntimeMessage('hirz:getFillCredentials', { id, includeTotp, kind }),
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
      if (!sender || sender.id !== chrome.runtime.id || sender.tab) {
        return false;
      }

      if (message?.action === 'hirz:quickFill' || message?.action === 'hirz:contextFill') {
        const scanned = scanLoginInputs(document);
        const context = message.action === 'hirz:contextFill';
        const target = context ? contextInput : pickPreferredInput(scanned, lastPreferredInput);
        contextInput = null;
        if (context && target?.isConnected && !scanned.some(entry => entry.input === target) &&
            ((message.kind === 'username' && isGenericUsernameCandidate(target)) ||
             (message.kind === 'copy' && isVisibleInput(target)))) {
          scanned.push({ input: target });
        }
        overlay.syncInputs(scanned);
        if (!target?.isConnected || !scanned.some(entry => entry.input === target)) {
          sendResponse({ ok: false });
          return false;
        }
        overlay.quickFill(target, context ? message.kind : undefined)
          .then(ok => sendResponse({ ok }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      if (message?.action === 'hirz:fillFromPopup') {
        if (message.origin !== location.origin) {
          sendResponse({ ok: false, errorKey: 'autofill.tabMismatch' });
          return false;
        }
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
          if ((filledUser || filledPass) && message.autoCopyId) void overlay.copyTotp(message.autoCopyId);
          sendResponse({ ok: Boolean(filledUser || filledPass || (fields.totpInput && message.totpCode)) });
          return false;
        }

        sendResponse({ ok: false });
        return false;
      }

      return false;
    });
  }
}

if (typeof document !== 'undefined') initContentScript();
