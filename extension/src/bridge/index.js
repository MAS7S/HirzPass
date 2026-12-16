import { mapWebAuthnErrorKey, unlockWithWebAuthnPrf } from '../popup/biometric.js';
import { normalizeLanguage, translate } from '../popup/i18n.js';
import { loadPopupPrefs, sendBackgroundMessage } from '../popup/rpc.js';

async function runBridge() {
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
  if (titleEl) titleEl.textContent = translate(lang, 'quickfill.verifying');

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

  let prfSecret = '';
  try {
    globalThis.focus?.();
    await new Promise(resolve => setTimeout(resolve, 60));

    const paramsRes = await sendBackgroundMessage('hirz:getBiometricParams');
    if (!paramsRes.ok) {
      await sendCompletion({ errorKey: paramsRes.errorKey || 'passkey.failed' });
      return;
    }

    prfSecret = await unlockWithWebAuthnPrf({
      credentialId: paramsRes.credentialId,
      salt: paramsRes.salt,
    });
    await sendCompletion({ prfSecret });
    prfSecret = '';
  } catch (error) {
    prfSecret = '';
    await sendCompletion({ errorKey: mapWebAuthnErrorKey(error) });
  } finally {
    prfSecret = '';
    globalThis.close?.();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void runBridge();
});
