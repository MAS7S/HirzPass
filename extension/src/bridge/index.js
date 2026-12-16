import { mapWebAuthnErrorKey, unlockWithWebAuthnPrf } from '../popup/biometric.js';
import { sendBackgroundMessage } from '../popup/rpc.js';

async function runBridge() {
  const params = new URLSearchParams(globalThis.location?.search || '');
  const req = params.get('req') || '';
  if (!req) {
    globalThis.close?.();
    return;
  }

  let prfSecret = '';
  try {
    const paramsRes = await sendBackgroundMessage('hirz:getBiometricParams');
    if (!paramsRes.ok) {
      await sendBackgroundMessage('hirz:completeBiometricBridge', {
        req,
        errorKey: paramsRes.errorKey || 'passkey.failed',
      });
      return;
    }

    prfSecret = await unlockWithWebAuthnPrf({
      credentialId: paramsRes.credentialId,
      salt: paramsRes.salt,
    });
    await sendBackgroundMessage('hirz:completeBiometricBridge', {
      req,
      prfSecret,
    });
    prfSecret = '';
  } catch (error) {
    prfSecret = '';
    await sendBackgroundMessage('hirz:completeBiometricBridge', {
      req,
      errorKey: mapWebAuthnErrorKey(error),
    });
  } finally {
    prfSecret = '';
    globalThis.close?.();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void runBridge();
});
