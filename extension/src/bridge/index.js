import { mapWebAuthnErrorKey, unlockWithWebAuthnPrf } from '../popup/biometric.js';
import { normalizeLanguage, translate } from '../popup/i18n.js';
import { loadPopupPrefs, sendBackgroundMessage } from '../popup/rpc.js';

async function initBridge() {
  const params = new URLSearchParams(globalThis.location?.search || '');
  const req = params.get('req') || '';
  if (!req) {
    globalThis.close?.();
    return;
  }

  const prefs = await loadPopupPrefs().catch(() => null);
  const lang = normalizeLanguage(prefs?.language || (navigator.language?.startsWith('ar') ? 'ar' : 'en'));
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  const theme = prefs?.theme || 'system';
  const dark = theme === 'dark' || (theme === 'system' && globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  if (dark) document.documentElement.setAttribute('data-theme', 'dark');

  const titleEl = document.getElementById('bridge-title');
  const errorEl = document.getElementById('bridge-error');
  const verifyBtn = document.getElementById('btn-bridge-verify');
  const verifyLabel = document.getElementById('label-bridge-verify');

  if (titleEl) titleEl.textContent = translate(lang, 'bridge.confirmTitle');
  if (verifyLabel) verifyLabel.textContent = translate(lang, 'unlock.biometricBtn');

  let completed = false;
  const sendCompletion = async payload => {
    if (completed) return;
    completed = true;
    await sendBackgroundMessage('hirz:completeBiometricBridge', { req, ...payload }).catch(() => {});
  };

  window.addEventListener('pagehide', () => {
    if (!completed) {
      void sendCompletion({ errorKey: 'passkey.canceled' });
    }
  });

  verifyBtn?.addEventListener('click', async () => {
    if (verifyBtn.disabled || completed) return;
    if (errorEl) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }
    verifyBtn.disabled = true;
    if (verifyLabel) verifyLabel.textContent = translate(lang, 'unlock.biometricBusy');

    let prfSecret = '';
    try {
      const paramsRes = await sendBackgroundMessage('hirz:getBiometricParams');
      if (!paramsRes.ok) {
        await sendCompletion({ errorKey: paramsRes.errorKey || 'passkey.failed' });
        globalThis.close?.();
        return;
      }

      prfSecret = await unlockWithWebAuthnPrf({
        credentialId: paramsRes.credentialId,
        salt: paramsRes.salt,
      });
      await sendCompletion({ prfSecret });
      prfSecret = '';
      globalThis.close?.();
    } catch (error) {
      prfSecret = '';
      const key = mapWebAuthnErrorKey(error);
      if (errorEl) {
        errorEl.textContent = translate(lang, key);
        errorEl.hidden = false;
      }
      verifyBtn.disabled = false;
      if (verifyLabel) verifyLabel.textContent = translate(lang, 'unlock.biometricBtn');
      verifyBtn.focus();
    }
  });

  globalThis.focus?.();
  verifyBtn?.focus();
}

document.addEventListener('DOMContentLoaded', () => {
  void initBridge();
});
