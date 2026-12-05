import assert from 'node:assert/strict';
import { test } from 'node:test';
import { credentialFeedback, isRevokedSession, requestPasswordReset } from '../web/src/auth-feedback.js';
import { vaultAttempts } from '../web/src/crypto/attempts.js';
import { isRecoveryHeaderCurrent, rotatedHeaderPatch, sameUnlockState } from '../web/src/crypto/vault-revision.js';

const rejected = code => () => Promise.reject(Object.assign(new Error(code), { code }));

test('sign-in and reset give the same feedback for different account states', async () => {
  const success = await requestPasswordReset(async () => {});
  for (const code of ['auth/user-not-found', 'auth/user-disabled', 'auth/wrong-password',
    'auth/invalid-credential', 'auth/too-many-requests']) {
    assert.equal(credentialFeedback(code), 'error.syncCredentials');
    assert.equal(await requestPasswordReset(rejected(code)), success);
  }
  await assert.rejects(requestPasswordReset(rejected('auth/network-request-failed')), /network-request-failed/);
});

test('revocation is distinguished from loss of network or Firestore access', () => {
  for (const code of ['auth/user-token-expired', 'auth/invalid-refresh-token', 'auth/invalid-user-token',
    'auth/user-disabled', 'auth/user-not-found', 'auth/requires-recent-login']) {
    assert.equal(isRevokedSession(code), true);
  }
  for (const code of ['auth/network-request-failed', 'unavailable', 'permission-denied']) {
    assert.equal(isRevokedSession(code), false);
  }
});

test('unlock delays grow, persist across reloads, and reset after authentication', async () => {
  const values = new Map();
  const storage = () => ({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  });
  let now = 10_000;
  const attempts = () => vaultAttempts(storage, undefined, () => now);
  const wrong = async () => { throw new Error('vault authentication failed'); };
  const success = async () => 'unlocked';
  let attempt = attempts();
  for (let i = 0; i < 3; i++) {
    await assert.rejects(attempt('vault', 'master', wrong), /authentication failed/);
  }
  attempt = attempts();
  await assert.rejects(attempt('vault', 'master', success), /tryAgainLater/);
  assert.equal(await attempt('vault', 'recovery', success), 'unlocked');
  now += 1_000;
  await assert.rejects(attempt('vault', 'master', wrong), /authentication failed/);
  now += 1_000;
  await assert.rejects(attempt('vault', 'master', success), /tryAgainLater/);
  now += 1_000;
  await assert.rejects(attempt('vault', 'master', rejected('storage')), /storage/);
  assert.equal(await attempt('vault', 'master', success), 'unlocked');
  assert.equal(values.size, 0);
  await assert.rejects(attempt('vault', 'master', wrong), /authentication failed/);
  assert.equal(await attempt('vault', 'master', success), 'unlocked');
});

test('synced header rotation invalidates the active session and local unlock wrappers', () => {
  const header = { version: 1, vaultId: 'vault', salt: 'salt', nonce: 'nonce', ciphertext: 'wrapped' };
  const recovery = { version: 1, nonce: 'recoveryNonce', ciphertext: 'recovery' };
  const profile = { header, cloud: 'account', passkey: {}, recovery };
  const nextHeader = { ...header, salt: 'nextSalt', nonce: 'nextNonce', ciphertext: 'nextWrapped' };
  assert.ok(sameUnlockState(profile, structuredClone(profile)));
  const rotated = { ...profile, ...rotatedHeaderPatch(profile, nextHeader, 'account') };
  assert.deepEqual(rotated.header, nextHeader);
  assert.equal(rotated.recovery, undefined);
  assert.equal(rotated.passkey, undefined);
  assert.equal(sameUnlockState(profile, rotated), false);
  assert.deepEqual(rotatedHeaderPatch(profile, nextHeader, 'other'), {});
  assert.deepEqual(rotatedHeaderPatch(profile, { ...nextHeader, vaultId: 'other' }, 'account'), {});
  assert.deepEqual(rotatedHeaderPatch({ ...profile, rotation: nextHeader }, nextHeader, 'account'), {});
});

test('cloud recovery requires the exact confirmed header and no pending rotation', () => {
  const header = { version: 1, vaultId: 'vault', salt: 'salt', nonce: 'nonce', ciphertext: 'wrapped' };
  const updated = { ...header, nonce: 'nextNonce', ciphertext: 'nextWrapped' };
  assert.equal(isRecoveryHeaderCurrent({ header }, structuredClone(header)), true);
  assert.equal(isRecoveryHeaderCurrent({ header }, undefined), false);
  assert.equal(isRecoveryHeaderCurrent({ header }, updated), false);
  assert.equal(isRecoveryHeaderCurrent({ header: updated }, header), false);
  assert.equal(isRecoveryHeaderCurrent({ header, rotation: updated }, header), false);
});
