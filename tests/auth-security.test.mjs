import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { VaultUiError } from '../web/src/errors.js';
import { credentialFeedback, googleFeedback, isRevokedSession, requestPasswordReset } from '../web/src/auth-feedback.js';
import { vaultAttempts } from '../web/src/crypto/attempts.js';
import {
  completedRotationPatch, hasOldRecoveryCode, isRecoveryHeaderCurrent, needsNewRecoveryCode, remoteVaultPatch,
  sameUnlockState, shownCodeStatus,
} from '../web/src/crypto/vault-revision.js';
import {
  findAutoQuickUnlockCandidate, hasAutoQuickUnlockCandidate, isVaultOwnedBy, quickUnlockError,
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

test('Enter on a sign-in form signs in, and never resets the password or creates an account', async () => {
  for (const page of ['auth.html', 'index.html']) {
    const html = await readFile(new URL(`../web/${page}`, import.meta.url), 'utf8');
    const form = /<form id="email-sign-in"[^]*?<\/form>/.exec(html)[0];
    // A browser presses the first submit button.
    const [first] = form.match(/<button\b[^>]*>/g).filter(button => !/type="button"/.test(button));
    assert.match(first, /value="login"/, page);
  }
});

test('closing the Google window is a cancel, not a failure', () => {
  for (const code of ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled']) {
    assert.equal(googleFeedback(code), 'access.windowsGoogleCanceled');
  }
  for (const code of ['auth/popup-blocked', 'auth/network-request-failed', 'google/failed', undefined]) {
    assert.equal(googleFeedback(code), undefined);
  }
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

const vaultHeader = { version: 1, vaultId: 'vault', salt: 'salt', nonce: 'nonce', ciphertext: 'wrapped' };
const nextHeader = { ...vaultHeader, salt: 'nextSalt', nonce: 'nextNonce', ciphertext: 'nextWrapped' };
const oldWrapper = { version: 1, nonce: 'oldNonce', ciphertext: 'old' };
const wrapper = { version: 2, salt: 'salt', nonce: 'firstNonce', ciphertext: 'first' };
const nextWrapper = { version: 2, salt: 'nextSalt', nonce: 'secondNonce', ciphertext: 'second' };
const follow = (profile, remote) => ({ ...profile, ...remoteVaultPatch(profile, remote, 'account') });

test('synced header rotation invalidates the active session and local unlock wrappers', () => {
  const profile = { header: vaultHeader, cloud: 'account', passkey: {}, recovery: wrapper };
  const remote = { header: nextHeader, recovery: nextWrapper };
  assert.ok(sameUnlockState(profile, structuredClone(profile)));
  const rotated = follow(profile, remote);
  assert.deepEqual(rotated.header, nextHeader);
  assert.deepEqual(rotated.recovery, nextWrapper);
  assert.equal(rotated.passkey, undefined);
  assert.equal(sameUnlockState(profile, rotated), false);
  assert.deepEqual(remoteVaultPatch(rotated, remote, 'account'), {});
  assert.deepEqual(remoteVaultPatch(profile, remote, 'other'), {});
  assert.deepEqual(remoteVaultPatch(profile, { header: null }, 'account'), {});
  assert.deepEqual(remoteVaultPatch(profile, { ...remote, header: { ...nextHeader, vaultId: 'other' } }, 'account'), {});
  assert.deepEqual(remoteVaultPatch({ ...profile, rotation: nextHeader }, remote, 'account'), {});
});

test('a password change keeps the recovery code and a new code arrives with its header', () => {
  const pending = {
    header: vaultHeader, rotation: nextHeader, resetRecovery: true, passkey: {}, recovery: wrapper, recoveryNotice: 'used',
  };
  const resumed = { ...pending, ...completedRotationPatch(nextHeader) };
  assert.deepEqual(resumed.header, nextHeader);
  assert.equal(resumed.rotation, undefined);
  assert.equal(resumed.passkey, undefined);
  assert.deepEqual(resumed.recovery, wrapper);
  assert.equal(needsNewRecoveryCode(resumed), true);
  const replaced = { ...pending, ...completedRotationPatch(nextHeader, nextWrapper) };
  assert.deepEqual(replaced.recovery, nextWrapper);
  assert.equal(needsNewRecoveryCode(replaced), false);
});

test('one new code retires the old codes on every device and sync cannot restore them', () => {
  const device = { header: vaultHeader, cloud: 'account', recovery: oldWrapper };
  assert.equal(hasOldRecoveryCode(device), true);
  assert.equal(needsNewRecoveryCode(device), true);
  // Until then the old code stays, even beside a shared code made earlier.
  assert.deepEqual(remoteVaultPatch(device, { header: vaultHeader }, 'account'), {});
  assert.deepEqual(remoteVaultPatch(device, { header: vaultHeader, recovery: wrapper }, 'account'), {});

  const remote = { header: nextHeader, recovery: wrapper };
  const creator = { ...device, ...completedRotationPatch(nextHeader, wrapper) };
  for (const profile of [creator, follow(device, remote), follow(creator, remote)]) {
    assert.deepEqual(profile.recovery, wrapper);
    assert.equal(needsNewRecoveryCode(profile), false);
    assert.equal(JSON.stringify(profile).includes('oldNonce'), false);
  }
});

test('a recovery code that disappears or is swapped on the server is never lost silently', () => {
  const profile = { header: vaultHeader, cloud: 'account', recovery: wrapper };
  const gone = follow(profile, { header: vaultHeader });
  assert.equal(gone.recoveryNotice, 'lost');
  assert.deepEqual(gone.recovery, wrapper);
  assert.equal(needsNewRecoveryCode(gone), true);
  assert.deepEqual(remoteVaultPatch(gone, { header: vaultHeader }, 'account'), {});

  const swapped = follow(profile, { header: vaultHeader, recovery: nextWrapper });
  assert.equal(swapped.recoveryNotice, 'lost');
  assert.deepEqual(swapped.recovery, wrapper);

  for (const recovery of [wrapper, oldWrapper]) {
    const rotated = follow({ ...profile, recovery }, { header: nextHeader });
    assert.equal(rotated.recovery, undefined);
    assert.equal(rotated.recoveryNotice, 'lost');
    assert.equal(follow(rotated, { header: nextHeader }).recoveryNotice, 'lost');
    const repaired = follow(rotated, { header: nextHeader, recovery: nextWrapper });
    assert.deepEqual(repaired.recovery, nextWrapper);
    assert.equal(needsNewRecoveryCode(repaired), false);
  }
});

test('a recovery wrapper whose salt alone changed is not trusted', () => {
  const profile = { header: vaultHeader, cloud: 'account', recovery: wrapper };
  const damaged = follow(profile, { header: vaultHeader, recovery: { ...wrapper, salt: 'otherSalt' } });
  assert.equal(damaged.recoveryNotice, 'lost');
  assert.deepEqual(damaged.recovery, wrapper);
});

test('a code that was shown is reported as on, off or unsure, never wrongly', () => {
  const shown = state => ({
    header: vaultHeader, cloud: 'account', recovery: wrapper, shownCode: { nonce: nextWrapper.nonce, state },
  });
  assert.equal(shownCodeStatus({ recovery: wrapper }), undefined);
  assert.equal(shownCodeStatus(shown('shown')), 'inactive');
  assert.equal(shownCodeStatus(shown('told')), undefined);
  assert.equal(shownCodeStatus(shown('saving')), 'unsure');
  assert.equal(shownCodeStatus({ ...shown('saving'), cloud: undefined }), 'inactive');

  // Only the server settles an interrupted save.
  const unchanged = { header: vaultHeader, recovery: wrapper };
  const other = { header: nextHeader, recovery: { ...nextWrapper, nonce: 'thirdNonce' } };
  const accepted = { header: nextHeader, recovery: nextWrapper };
  assert.equal(shownCodeStatus(follow(shown('saving'), unchanged)), 'inactive');
  assert.equal(shownCodeStatus(follow(shown('saving'), other)), 'inactive');
  assert.equal(shownCodeStatus(follow({ ...shown('saving'), recovery: oldWrapper }, { header: vaultHeader })), 'inactive');
  for (const state of ['shown', 'saving', 'told']) assert.equal(shownCodeStatus(follow(shown(state), accepted)), 'active');
  const confirmed = { ...shown('saving'), ...completedRotationPatch(nextHeader, nextWrapper) };
  assert.equal(shownCodeStatus(confirmed), undefined);
});

test('a device that never knew a code asks once and adopts one that appears', () => {
  const profile = { header: vaultHeader, cloud: 'account' };
  const asked = follow(profile, { header: vaultHeader });
  assert.equal(asked.recoveryNotice, 'missing');
  assert.equal(needsNewRecoveryCode(asked), true);
  assert.equal(needsNewRecoveryCode({ ...asked, cloud: undefined }), false);
  const dismissed = { ...asked, recoveryNotice: 'dismissed' };
  assert.equal(needsNewRecoveryCode(dismissed), false);
  assert.deepEqual(remoteVaultPatch(dismissed, { header: vaultHeader }, 'account'), {});
  assert.deepEqual(follow(dismissed, { header: vaultHeader, recovery: wrapper }).recovery, wrapper);
  // A used code keeps asking for its replacement until the wrapper changes.
  const used = { ...profile, recovery: wrapper, recoveryNotice: 'used' };
  assert.equal(needsNewRecoveryCode(follow(used, { header: nextHeader, recovery: wrapper })), true);
  assert.equal(needsNewRecoveryCode(follow(used, { header: nextHeader, recovery: nextWrapper })), false);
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

test('a device prompt that timed out or was closed needs no message on any platform', () => {
  const browser = name => Object.assign(new Error(name), { name });
  const windows = key => new VaultUiError(key);
  const device = code => Object.assign(new Error('Device authentication cancelled or unavailable'), { code });
  const web = {}, desktop = { desktop: true }, android = { android: true };

  assert.equal(quickUnlockError(browser('NotAllowedError'), web), undefined);
  assert.equal(quickUnlockError(windows('passkey.windowsCanceled'), desktop), undefined);
  assert.equal(quickUnlockError(device('closed'), android), undefined);

  assert.equal(quickUnlockError(windows('passkey.lockout'), desktop), 'passkey.lockout');
  assert.equal(quickUnlockError(device('lockout'), android), 'passkey.lockout');

  // A browser may refuse a prompt that no click asked for.
  assert.equal(quickUnlockError(browser('SecurityError'), { automatic: true }), undefined);
  assert.equal(quickUnlockError(browser('SecurityError'), web), 'passkey.failed');

  assert.equal(quickUnlockError(windows('passkey.windowsBusy'), desktop), 'passkey.windowsBusy');
  for (const platform of [web, desktop, android]) {
    assert.equal(quickUnlockError(browser('UnknownError'), platform), 'passkey.failed');
    assert.equal(quickUnlockError(windows('vault.credentialsChanged'), platform), 'vault.credentialsChanged');
  }
  assert.equal(quickUnlockError(browser('NotAllowedError'), android), 'passkey.failed');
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
