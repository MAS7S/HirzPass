const rejectedCredentials = new Set([
  'auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/wrong-password',
  'auth/user-not-found', 'auth/user-disabled', 'auth/too-many-requests',
]);

export const credentialFeedback = code => rejectedCredentials.has(code) ? 'error.syncCredentials' : undefined;

// The person closed Google's window. The Android app reports it with the first code too.
const canceledGoogle = new Set(['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled']);

export const googleFeedback = code => canceledGoogle.has(code) ? 'access.windowsGoogleCanceled' : undefined;

const secondStepErrors = {
  'auth/invalid-verification-code': 'mfa.wrongCode',
  'auth/missing-verification-code': 'mfa.wrongCode',
  'auth/invalid-multi-factor-session': 'mfa.expired',
  'auth/missing-multi-factor-session': 'mfa.expired',
  'auth/multi-factor-info-not-found': 'mfa.expired',
  'auth/code-expired': 'mfa.expired',
  'auth/invalid-verification-id': 'mfa.expired',
  'auth/totp-challenge-timeout': 'mfa.expired', // Firebase has no code of its own for this server answer.
  'auth/user-mismatch': 'mfa.wrongAccount',
  'auth/operation-not-allowed': 'mfa.unavailable',
  'auth/too-many-requests': 'access.rateLimited',
  'auth/network-request-failed': 'error.syncOffline',
};

export const secondStepFeedback = code => secondStepErrors[code];

export async function requestPasswordReset(send) {
  try {
    await send();
  } catch (error) {
    if (!rejectedCredentials.has(error.code)) throw error;
  }
  return 'sync.resetSent';
}

const revokedSessionErrors = new Set([
  'auth/user-token-expired', 'auth/invalid-user-token', 'auth/invalid-refresh-token',
  'auth/user-disabled', 'auth/user-not-found', 'auth/requires-recent-login',
]);

export const isRevokedSession = code => revokedSessionErrors.has(code);
