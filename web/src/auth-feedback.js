const rejectedCredentials = new Set([
  'auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/wrong-password',
  'auth/user-not-found', 'auth/user-disabled', 'auth/too-many-requests',
]);

export const credentialFeedback = code => rejectedCredentials.has(code) ? 'error.syncCredentials' : undefined;

export async function requestPasswordReset(send) {
  try {
    await send();
  } catch (error) {
    if (!rejectedCredentials.has(error.code)) throw error;
  }
  return 'sync.resetSent';
}
