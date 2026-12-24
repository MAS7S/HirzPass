import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { credentialFeedback, isRevokedSession, requestPasswordReset } from '../web/src/auth-feedback.js';
import { vaultAttempts } from '../web/src/crypto/attempts.js';
import {
  completedRotationPatch, hasOldRecoveryCode, isRecoveryHeaderCurrent, recoveryWrapper, retiredRecoveryPatch,
  rotatedHeaderPatch, sameUnlockState,
} from '../web/src/crypto/vault-revision.js';
import {
  findAutoQuickUnlockCandidate, hasAutoQuickUnlockCandidate, isVaultOwnedBy, isWebQuickUnlockGestureBlock,
  shouldAutoQuickUnlock, shouldKeepSplashOnHidden,
} from '../web/src/crypto/quick-unlock.js';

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

test('readable storage with rejected writes still limits retries in this window', async () => {
  let now = 10_000;
  let stored = JSON.stringify({ failures: 1, until: 0 });
  let writable = false;
  const storage = () => ({
    getItem: () => stored,
    setItem: (_, value) => {
      if (!writable) throw new Error('quota exceeded');
      stored = value;
    },
    removeItem: () => {
      if (!writable) throw new Error('read-only');
      stored = null;
    },
  });
  const attempt = vaultAttempts(storage, undefined, () => now);
  // Tauri rejects IPC calls with strings, while WASM rejects with Error objects.
  const wrong = () => Promise.reject('vault authentication failed');
  const verify = callback => attempt('legacy-windows', 'master', callback);
  await assert.rejects(verify(wrong), /authentication failed/);
  await assert.rejects(verify(wrong), /authentication failed/);
  await assert.rejects(verify(() => true), /tryAgainLater/);
  now += 1_000;
  assert.equal(await verify(() => true), true);
  writable = true;
  await assert.rejects(verify(wrong), /authentication failed/);
  assert.equal(JSON.parse(stored).failures, 1);
});

test('without Web Locks only one verification per vault and method runs at a time', async () => {
  const attempt = vaultAttempts(() => { throw new Error('unavailable'); });
  let finish;
  const pending = attempt('vault', 'recovery', () => new Promise(resolve => { finish = resolve; }));
  await assert.rejects(attempt('vault', 'recovery', () => assert.fail('duplicate verification')), /tryAgainLater/);
  assert.equal(await attempt('other', 'recovery', () => true), true);
  finish(true);
  assert.equal(await pending, true);
  assert.equal(await attempt('vault', 'recovery', () => true), true);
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

test('an interrupted cloud reset keeps the old recovery code until a new one is saved', () => {
  const recovery = { version: 1, nonce: 'oldNonce', ciphertext: 'old' };
  const replacement = { version: 2, salt: 'salt', nonce: 'newNonce', ciphertext: 'new' };
  const pending = { header: { nonce: 'before' }, rotation: { nonce: 'after' }, resetRecovery: true, passkey: {}, recovery };
  const resumed = { ...pending, ...completedRotationPatch(pending.rotation) };
  assert.deepEqual(resumed.header, pending.rotation);
  assert.equal(resumed.rotation, undefined);
  assert.equal(resumed.passkey, undefined);
  assert.deepEqual(resumed.recovery, recovery);
  assert.deepEqual({ ...pending, ...completedRotationPatch(pending.rotation, replacement) }.recovery, replacement);
});

test('an old recovery code is removed only on confirmation and sync cannot restore it', () => {
  const header = { version: 1, vaultId: 'vault', salt: 'salt', nonce: 'nonce', ciphertext: 'wrapped' };
  const next = { ...header, nonce: 'nextNonce', ciphertext: 'nextWrapped' };
  const old = { version: 1, nonce: 'oldNonce', ciphertext: 'old' };
  const replacement = { version: 2, salt: 'salt', nonce: 'newNonce', ciphertext: 'new' };
  const oldCode = 'ab'.repeat(32), newCode = 'hsgf-shsg 9gk8KHGSHSG6WHSG';
  const device = { header, cloud: 'account', recovery: old };
  assert.equal(hasOldRecoveryCode(device), true);
  assert.equal(hasOldRecoveryCode({ header }), false);
  assert.equal(recoveryWrapper(device, newCode), old);

  const unconfirmed = { ...device, pendingRecovery: replacement };
  assert.equal(hasOldRecoveryCode(unconfirmed), true);
  assert.equal(recoveryWrapper(unconfirmed, oldCode), old);
  assert.equal(recoveryWrapper(unconfirmed, newCode), replacement);

  const confirmed = { ...unconfirmed, ...retiredRecoveryPatch(unconfirmed, next) };
  assert.equal(hasOldRecoveryCode(confirmed), false);
  assert.equal(JSON.stringify(confirmed).includes('oldNonce'), false);
  const synced = { ...confirmed, ...completedRotationPatch(confirmed.rotation) };
  assert.deepEqual(synced.header, next);
  assert.deepEqual(synced.recovery, replacement);
  assert.equal(recoveryWrapper(synced, oldCode), replacement);

  // Every other device drops its old wrapper, and none of them can send one back with a header.
  const other = { ...unconfirmed, ...rotatedHeaderPatch(unconfirmed, next, 'account') };
  assert.equal(other.recovery, undefined);
  assert.equal(other.pendingRecovery, undefined);
  assert.deepEqual({ ...synced, ...rotatedHeaderPatch(synced, next, 'account') }, synced);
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

test('web quick unlock silently handles browser user-gesture blocks only during automatic attempts', () => {
  const notAllowed = Object.assign(new Error('NotAllowed'), { name: 'NotAllowedError' });
  const securityErr = Object.assign(new Error('Security'), { name: 'SecurityError' });
  const otherErr = Object.assign(new Error('Failed'), { name: 'UnknownError' });

  assert.equal(isWebQuickUnlockGestureBlock(notAllowed, { automatic: true, desktop: false, android: false }), true);
  assert.equal(isWebQuickUnlockGestureBlock(securityErr, { automatic: true, desktop: false, android: false }), true);
  assert.equal(isWebQuickUnlockGestureBlock(otherErr, { automatic: true, desktop: false, android: false }), false);
  assert.equal(isWebQuickUnlockGestureBlock(notAllowed, { automatic: false, desktop: false, android: false }), false);
  assert.equal(isWebQuickUnlockGestureBlock(notAllowed, { automatic: true, desktop: true, android: false }), false);
  assert.equal(isWebQuickUnlockGestureBlock(notAllowed, { automatic: true, desktop: false, android: true }), false);
});

test('auto quick unlock respects visibility, windows session lock, and active requests', () => {
  const base = {
    hidden: false,
    automaticUnlock: true,
    passkeyRequest: null,
    desktop: false,
    windowsSessionLocked: false,
    session: null,
    usable: true,
    buttonHidden: false,
  };
  assert.equal(shouldAutoQuickUnlock(base), true);
  assert.equal(shouldAutoQuickUnlock({ ...base, desktop: true, windowsSessionLocked: true }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, desktop: false, windowsSessionLocked: true }), true);
  assert.equal(shouldAutoQuickUnlock({ ...base, hidden: true }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, automaticUnlock: false }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, usable: false }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, buttonHidden: true }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, session: {} }), false);
  assert.equal(shouldAutoQuickUnlock({ ...base, passkeyRequest: {} }), false);
});

test('vault ownership check unifies item.owner and item.cloud', () => {
  assert.equal(isVaultOwnedBy({ owner: 'alice' }, 'alice'), true);
  assert.equal(isVaultOwnedBy({ cloud: 'alice' }, 'alice'), true);
  assert.equal(isVaultOwnedBy({ owner: 'bob', cloud: 'alice' }, 'alice'), false);
  assert.equal(isVaultOwnedBy({ cloud: 'bob' }, 'alice'), false);
  assert.equal(isVaultOwnedBy({}, 'alice'), false);
  assert.equal(isVaultOwnedBy({}, undefined), true);
});

test('auto quick unlock candidate checks platform support, lock state, rotation, ownership, and usability', () => {
  const usable = { id: 'ok' };
  const unusable = { id: 'bad' };
  const isUsable = passkey => passkey?.id === 'ok';
  const aliceVault = { owner: 'alice', passkey: usable };
  const aliceCloud = { cloud: 'alice', passkey: usable };
  const bobVault = { owner: 'bob', passkey: usable };
  const rotatingVault = { owner: 'alice', passkey: usable, rotation: { nonce: 'n' } };
  const unownedVault = { passkey: usable };

  assert.equal(hasAutoQuickUnlockCandidate([], { supportsPasskeys: true, isUsable }), false);
  assert.equal(hasAutoQuickUnlockCandidate(null, { supportsPasskeys: true, isUsable }), false);
  assert.equal(hasAutoQuickUnlockCandidate([aliceVault], { supportsPasskeys: false, isUsable }), false);
  assert.equal(
    hasAutoQuickUnlockCandidate([aliceVault], { supportsPasskeys: true, desktop: true, windowsSessionLocked: true, isUsable }),
    false,
  );
  assert.equal(
    hasAutoQuickUnlockCandidate([aliceVault], { supportsPasskeys: true, desktop: false, windowsSessionLocked: true, isUsable }),
    true,
  );
  assert.equal(
    hasAutoQuickUnlockCandidate([{ owner: 'alice', passkey: unusable }, rotatingVault], { supportsPasskeys: true, isUsable }),
    false,
  );
  assert.equal(
    hasAutoQuickUnlockCandidate([bobVault, unownedVault], { supportsPasskeys: true, owner: 'alice', isUsable }),
    false,
  );
  assert.equal(
    hasAutoQuickUnlockCandidate([bobVault, aliceCloud], { supportsPasskeys: true, owner: 'alice', isUsable }),
    true,
  );
  assert.equal(
    hasAutoQuickUnlockCandidate([unownedVault], { supportsPasskeys: true, owner: undefined, isUsable }),
    true,
  );
});

test('hidden splash retention requires hidden state, automatic mode, unblocked access, and usable passkey', () => {
  const base = {
    hidden: true,
    automaticUnlock: true,
    blocked: false,
    desktop: false,
    windowsSessionLocked: false,
    session: null,
    supportsPasskeys: true,
    usable: true,
    buttonHidden: false,
  };
  assert.equal(shouldKeepSplashOnHidden(base), true);
  assert.equal(shouldKeepSplashOnHidden({ ...base, hidden: false }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, automaticUnlock: false }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, blocked: true }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, desktop: true, windowsSessionLocked: true }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, desktop: false, windowsSessionLocked: true }), true);
  assert.equal(shouldKeepSplashOnHidden({ ...base, session: {} }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, supportsPasskeys: false }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, usable: false }), false);
  assert.equal(shouldKeepSplashOnHidden({ ...base, buttonHidden: true }), false);
});

test('findAutoQuickUnlockCandidate selects newest owned usable passkey vault', () => {
  const usable = { id: 'p', envelope: { ciphertext: 'c' } };
  const older = { id: 'v1', owner: 'alice', created: 100, passkey: usable };
  const newer = { id: 'v2', cloud: 'alice', created: 200, passkey: usable };
  const other = { id: 'v3', owner: 'bob', created: 300, passkey: usable };
  const rotating = { id: 'v4', owner: 'alice', created: 400, rotation: {}, passkey: usable };
  const isUsable = p => Boolean(p?.id);

  assert.equal(
    findAutoQuickUnlockCandidate([older, newer, other, rotating], { supportsPasskeys: true, owner: 'alice', isUsable })?.id,
    'v2',
  );
  assert.equal(
    findAutoQuickUnlockCandidate([other, rotating], { supportsPasskeys: true, owner: 'alice', isUsable }),
    undefined,
  );
});

test('backup import waits for vault store initialization in startup and restore handlers', async () => {
  const appJs = await readFile('web/src/app.js', 'utf8');
  assert.match(appJs, /async function start\(\)\s*\{\s*el\('unlock-submit'\)\.disabled = true;\s*el\('import'\)\.disabled = true;/);
  assert.match(appJs, /el\('unlock-submit'\)\.disabled = false;\s*el\('import'\)\.disabled = false;/);
  assert.match(appJs, /el\('restore-form'\)\.onsubmit[\s\S]*await ensureStore\(\)/);
});

test('Stage 2 medium-severity security invariants hold across Rust, Android, and CI config', async () => {
  const helloRs = await readFile('src-tauri/src/windows_hello.rs', 'utf8');
  assert.doesNotMatch(helloRs, /\.protect_hello_key\(/);
  assert.match(helloRs, /passkey\.windowsHardwareUnavailable/);

  const domainsKt = await readFile('android/app/src/main/java/app/hirz/vault/AutofillDomains.kt', 'utf8');
  const deviceJava = await readFile('android/app/src/main/java/app/hirz/vault/HirzDevicePlugin.java', 'utf8');
  assert.doesNotMatch(domainsKt, /strict_domains/);
  assert.match(domainsKt, /subdomain_domains/);
  assert.match(domainsKt, /removePrefix\("www\."\)/);
  assert.match(deviceJava, /subdomainDomains/);

  const workflow = await readFile('.github/workflows/ci-release.yml', 'utf8');
  const usesRefs = [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map(m => m[1]);
  assert.ok(usesRefs.length > 0);
  for (const ref of usesRefs) {
    assert.match(ref, /@[0-9a-f]{40}$/, `Action not pinned to full commit SHA: ${ref}`);
  }
  const checkoutCount = usesRefs.filter(r => r.startsWith('actions/checkout@')).length;
  const persistFalseCount = (workflow.match(/persist-credentials:\s*false/g) ?? []).length;
  assert.equal(persistFalseCount, checkoutCount);
  assert.doesNotMatch(workflow, /gstatic\.com\/gpm-passkeys-privileged-apps/);
  assert.doesNotMatch(workflow, /cp\s+[^\n]*privileged_apps\.json/);
  assert.doesNotMatch(workflow, /^\s*environment:\s*production\b/m);

  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.ok(Object.hasOwn(pkg.dependencies, 'firebase'));
  assert.ok(!Object.hasOwn(pkg.devDependencies, 'firebase'));
  assert.equal(pkg.devDependencies.esbuild, '0.28.2');
});
