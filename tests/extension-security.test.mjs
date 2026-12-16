import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { VaultSession, newRecordId } from '../web/wasm/vault.js';
import { createBackgroundController, launchGoogleOAuthIdToken } from '../extension/src/background/index.js';
import { initWasm, lockSession, openName, unlockSession } from '../extension/src/core/crypto.js';
import { AUTO_LOCK_ALARM, createSessionManager } from '../extension/src/core/session-manager.js';
import {
  clearBiometricEnrollment,
  clearVaultCache,
  loadPrefs,
  loadVaultCache,
  saveBiometricEnrollment,
  savePrefs,
  saveVaultCache,
} from '../extension/src/core/storage.js';
import { translate } from '../extension/src/popup/i18n.js';

const ROOT = new URL('../', import.meta.url);
const encoder = new TextEncoder();

function createMemoryStorageBackend() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {};
    },
    async set(entries) {
      for (const [k, v] of Object.entries(entries)) {
        map.set(k, structuredClone(v));
      }
    },
    async remove(key) {
      map.delete(key);
    },
    rawMap: map,
  };
}

function makeFakeCipherFixture() {
  const b64u = len => 'A'.repeat(len);
  return {
    account: {
      uid: 'user-123',
      email: 'user@example.com',
      cloud: 'hirz-bd58e:user-123',
      lastSyncAt: 1700000000000,
    },
    header: {
      version: 1,
      vaultId: '0123456789abcdef0123456789abcdef',
      salt: b64u(22),
      nonce: b64u(32),
      ciphertext: b64u(64),
    },
    nameEnvelope: {
      version: 1,
      revision: 1,
      nonce: b64u(32),
      ciphertext: b64u(24),
    },
    cursor: { seconds: 100, nanoseconds: 0 },
    records: [
      {
        id: 'rec-1',
        envelope: {
          version: 1,
          revision: 1,
          nonce: b64u(32),
          ciphertext: b64u(24),
        },
        updatedAt: { seconds: 100, nanoseconds: 0 },
      },
    ],
  };
}

test('manifest.json enforces MV3, minimal permissions, and strict CSP', async () => {
  const manifest = JSON.parse(await readFile(new URL('extension/manifest.json', ROOT), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'alarms', 'identity']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.background?.service_worker, 'background.js');
  assert.equal(manifest.background?.type, 'module');
  assert.equal(manifest.action?.default_popup, 'popup.html');

  const csp = manifest.content_security_policy?.extension_pages ?? '';
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(
    csp,
    /connect-src 'self' https:\/\/identitytoolkit\.googleapis\.com https:\/\/securetoken\.googleapis\.com https:\/\/firestore\.googleapis\.com/,
  );
  assert.doesNotMatch(csp, /'unsafe-inline'|'unsafe-eval'|\*/);
});

test('extension source files contain no XSS sinks, inline scripts, or console logging', async () => {
  const popupHtml = await readFile(new URL('extension/popup.html', ROOT), 'utf8');
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc="popup\.js")[^>]*>/i);
  assert.doesNotMatch(popupHtml, /\son[a-z]+\s*=/i);

  const jsPaths = [
    'extension/src/background/index.js',
    'extension/src/core/config.js',
    'extension/src/core/crypto.js',
    'extension/src/core/firebase-sync.js',
    'extension/src/core/session-manager.js',
    'extension/src/core/storage.js',
    'extension/src/popup/biometric.js',
    'extension/src/popup/i18n.js',
    'extension/src/popup/index.js',
    'extension/src/popup/rpc.js',
  ];

  for (const rel of jsPaths) {
    const src = await readFile(new URL(rel, ROOT), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/, `${rel} contains DOM XSS sink`);
    assert.doesNotMatch(src, /\beval\s*\(|\bnew\s+Function\b/, `${rel} contains dynamic code eval`);
    assert.doesNotMatch(src, /\bconsole\.(log|info|debug|warn|error)\b/, `${rel} logs to console`);
    assert.doesNotMatch(src, /\bsessionStorage\b/, `${rel} touches sessionStorage`);
    assert.doesNotMatch(src, /apis\.google\.com/, `${rel} references apis.google.com`);
    if (rel !== 'extension/src/popup/rpc.js') {
      assert.doesNotMatch(src, /\blocalStorage\b/, `${rel} touches localStorage`);
    }
  }
});

test('storage.js rejects plaintext/forbidden secret keys and accepts valid encrypted cache and prefs', async () => {
  const backend = createMemoryStorageBackend();
  const valid = makeFakeCipherFixture();

  const saved = await saveVaultCache(valid, backend);
  assert.equal(saved.header.vaultId, valid.header.vaultId);
  assert.equal(saved.records.length, 1);

  const loaded = await loadVaultCache(backend);
  assert.deepEqual(loaded, saved);

  const prefs = await savePrefs({ autoLockMinutes: 15, language: 'ar', theme: 'dark' }, backend);
  assert.deepEqual(prefs, { autoLockMinutes: 15, language: 'ar', theme: 'dark' });
  assert.deepEqual(await loadPrefs(backend), prefs);

  const forbiddenKeys = [
    'password',
    'masterPassword',
    'sessionKey',
    'key',
    'vaultKey',
    'plaintext',
    'decrypted',
    'totp',
    'cardNumber',
    'cardCode',
    'cardPin',
    'notes',
    'username',
    'passwordHistory',
    'customFields',
    'siteKey',
    'idToken',
    'accessToken',
    'refreshToken',
  ];

  for (const secretKey of forbiddenKeys) {
    await assert.rejects(
      saveVaultCache({ ...valid, [secretKey]: 'leak' }, backend),
      { key: 'error.localSyncFormat' },
      `Expected cache top-level forbidden key ${secretKey} to be rejected`,
    );
    await assert.rejects(
      saveVaultCache({ ...valid, account: { ...valid.account, [secretKey]: 'leak' } }, backend),
      { key: 'error.localSyncFormat' },
      `Expected account forbidden key ${secretKey} to be rejected`,
    );
    await assert.rejects(
      saveVaultCache(
        {
          ...valid,
          records: [{ ...valid.records[0], envelope: { ...valid.records[0].envelope, [secretKey]: 'leak' } }],
        },
        backend,
      ),
      { key: 'error.localSyncFormat' },
      `Expected envelope forbidden key ${secretKey} to be rejected`,
    );
    await assert.rejects(
      savePrefs({ autoLockMinutes: 5, language: 'en', theme: 'system', [secretKey]: 'leak' }, backend),
      { key: 'error.localSyncFormat' },
      `Expected prefs forbidden key ${secretKey} to be rejected`,
    );
  }
});

test('background controller + sessionManager + real WASM enforce zero-knowledge unlock, field scoping, auto-lock, and signOut', async () => {
  const wasmBytes = await readFile(new URL('web/wasm/vault_bg.wasm', ROOT));
  await initWasm(wasmBytes);

  const masterPhrase = 'correct horse battery staple extension test';
  const vault = VaultSession.create(encoder.encode(masterPhrase));
  const header = JSON.parse(vault.headerJson());
  const nameEnvelope = JSON.parse(
    vault.sealRecord(header.vaultId, 1, encoder.encode(JSON.stringify({ vaultName: 'Personal Vault' }))),
  );

  const loginId = newRecordId();
  const loginEnvelope = JSON.parse(
    vault.sealRecord(
      loginId,
      1,
      encoder.encode(
        JSON.stringify({
          type: 'password',
          title: 'GitHub',
          username: 'octocat@example.com',
          password: 's3cr3t-password-value',
          url: 'https://github.com/login',
          websites: ['https://github.com'],
          totp: 'JBSWY3DPEHPK3PXP',
          notes: 'private recovery note',
          favorite: true,
          trashed: false,
          modifiedAt: 1700000001000,
        }),
      ),
    ),
  );

  const trashedId = newRecordId();
  const trashedEnvelope = JSON.parse(
    vault.sealRecord(
      trashedId,
      1,
      encoder.encode(
        JSON.stringify({
          type: 'password',
          title: 'Old Account',
          username: 'old@example.com',
          password: 'old-password',
          trashed: true,
        }),
      ),
    ),
  );

  const noteId = newRecordId();
  const noteEnvelope = JSON.parse(
    vault.sealRecord(
      noteId,
      1,
      encoder.encode(
        JSON.stringify({
          type: 'note',
          title: 'Secret Note',
          notes: 'classified',
        }),
      ),
    ),
  );

  vault.lock();
  vault.free();

  const backend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(backend),
    saveVaultCache: cache => saveVaultCache(cache, backend),
    clearVaultCache: () => clearVaultCache(backend),
    loadPrefs: () => loadPrefs(backend),
    savePrefs: prefs => savePrefs(prefs, backend),
  };

  await storage.saveVaultCache({
    account: {
      uid: 'uid-1',
      email: 'octocat@example.com',
      cloud: 'hirz-bd58e:uid-1',
      lastSyncAt: 1700000001000,
    },
    header,
    nameEnvelope,
    cursor: { seconds: 10, nanoseconds: 0 },
    records: [
      { id: loginId, envelope: loginEnvelope, updatedAt: { seconds: 10, nanoseconds: 0 } },
      { id: trashedId, envelope: trashedEnvelope, updatedAt: { seconds: 10, nanoseconds: 0 } },
      { id: noteId, envelope: noteEnvelope, updatedAt: { seconds: 10, nanoseconds: 0 } },
    ],
  });

  const alarmCalls = [];
  const alarms = {
    async create(name, info) {
      alarmCalls.push({ op: 'create', name, info });
    },
    async clear(name) {
      alarmCalls.push({ op: 'clear', name });
    },
  };

  let lockSessionCalls = 0;
  const sessionManager = createSessionManager({
    alarms,
    crypto: {
      initWasm,
      unlockSession,
      lockSession: session => {
        if (session) lockSessionCalls += 1;
        lockSession(session);
      },
      openName,
    },
  });

  const controller = createBackgroundController({
    getFirebase: () => ({
      waitForAuthReady: async () => ({ uid: 'uid-1', email: 'octocat@example.com' }),
      signOut: async () => {},
    }),
    storage,
    sessionManager,
  });

  const badUnlock = await controller.handleMessage({
    action: 'hirz:unlockVault',
    masterPassword: 'wrong master password phrase',
  });
  assert.equal(badUnlock.ok, false);
  assert.equal(badUnlock.errorKey, 'error.wrongMaster');

  const unlockRes = await controller.handleMessage({
    action: 'hirz:unlockVault',
    masterPassword: masterPhrase,
  });
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.state.unlocked, true);
  assert.equal(unlockRes.state.vaultName, 'Personal Vault');
  assert.ok(alarmCalls.some(c => c.op === 'create' && c.name === AUTO_LOCK_ALARM));

  const listRes = await controller.handleMessage({ action: 'hirz:listItems' });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.items.length, 1);
  const [summary] = listRes.items;
  assert.equal(summary.id, loginId);
  assert.equal(summary.title, 'GitHub');
  assert.equal(summary.username, 'octocat@example.com');
  assert.equal('password' in summary, false);
  assert.equal('totp' in summary, false);
  assert.equal('notes' in summary, false);
  assert.equal('cardNumber' in summary, false);
  assert.equal('customFields' in summary, false);

  const userField = await controller.handleMessage({
    action: 'hirz:getItemField',
    id: loginId,
    field: 'username',
  });
  assert.deepEqual(userField, { ok: true, value: 'octocat@example.com' });

  const passField = await controller.handleMessage({
    action: 'hirz:getItemField',
    id: loginId,
    field: 'password',
  });
  assert.deepEqual(passField, { ok: true, value: 's3cr3t-password-value' });

  const totpField = await controller.handleMessage({
    action: 'hirz:getItemField',
    id: loginId,
    field: 'totp',
  });
  assert.deepEqual(totpField, { ok: false, errorKey: 'error.unsupportedField' });

  const trashedField = await controller.handleMessage({
    action: 'hirz:getItemField',
    id: trashedId,
    field: 'password',
  });
  assert.deepEqual(trashedField, { ok: false, errorKey: 'error.passwordUnavailable' });

  const lockCountBeforeAlarm = lockSessionCalls;
  const lockedByAlarm = await controller.handleAlarm({ name: AUTO_LOCK_ALARM });
  assert.equal(lockedByAlarm, true);
  assert.equal(lockSessionCalls, lockCountBeforeAlarm + 1);
  assert.equal(sessionManager.isUnlocked(), false);

  const postAlarmState = await controller.handleMessage({ action: 'hirz:getState' });
  assert.equal(postAlarmState.ok, true);
  assert.equal(postAlarmState.state.unlocked, false);
  assert.equal(postAlarmState.state.lockReason, 'timeout');

  const postAlarmList = await controller.handleMessage({ action: 'hirz:listItems' });
  assert.deepEqual(postAlarmList, { ok: false, errorKey: 'error.locked' });

  const postAlarmField = await controller.handleMessage({
    action: 'hirz:getItemField',
    id: loginId,
    field: 'password',
  });
  assert.deepEqual(postAlarmField, { ok: false, errorKey: 'error.locked' });

  const reunlock = await controller.handleMessage({
    action: 'hirz:unlockVault',
    masterPassword: masterPhrase,
  });
  assert.equal(reunlock.ok, true);
  assert.equal(reunlock.state.unlocked, true);

  const signOutRes = await controller.handleMessage({ action: 'hirz:signOut' });
  assert.equal(signOutRes.ok, true);
  assert.equal(signOutRes.state.signedIn, false);
  assert.equal(signOutRes.state.unlocked, false);
  assert.equal(signOutRes.state.hasCachedVault, false);
  assert.equal(await storage.loadVaultCache(), null);
});

test('dist-extension bundle contains all MV3 artifacts without apis.google.com or XMLHttpRequest', async () => {
  const requiredFiles = [
    'dist-extension/manifest.json',
    'dist-extension/background.js',
    'dist-extension/popup.js',
    'dist-extension/popup.html',
    'dist-extension/popup.css',
    'dist-extension/vault_bg.wasm',
    'dist-extension/icons/vault-192.png',
  ];

  for (const rel of requiredFiles) {
    await access(new URL(rel, ROOT));
  }

  const backgroundBundle = await readFile(new URL('dist-extension/background.js', ROOT), 'utf8');
  const popupBundle = await readFile(new URL('dist-extension/popup.js', ROOT), 'utf8');

  assert.doesNotMatch(backgroundBundle, /apis\.google\.com/);
  assert.doesNotMatch(backgroundBundle, /\bXMLHttpRequest\b/);
  assert.doesNotMatch(backgroundBundle, /\beval\s*\(|\bnew\s+Function\b/);

  assert.doesNotMatch(popupBundle, /apis\.google\.com/);
  assert.doesNotMatch(popupBundle, /\bXMLHttpRequest\b/);
  assert.doesNotMatch(popupBundle, /\beval\s*\(|\bnew\s+Function\b/);
});

test('i18n covers all background and core error keys in English and Arabic', () => {
  const errorKeys = [
    'error.generic',
    'error.wrongMaster',
    'error.masterLength',
    'error.inputLength',
    'error.invalidBackup',
    'error.unsupportedAccount',
    'error.syncCredentials',
    'error.quota',
    'error.passwordUnavailable',
    'error.copy',
    'error.noCloudVault',
    'error.sync',
    'error.syncOffline',
    'error.setup',
    'error.locked',
    'error.missingLocal',
    'error.cloudSyncFormat',
    'error.localSyncFormat',
    'error.vaultDeleting',
    'error.unsupportedField',
    'error.unsupportedAction',
    'clipboard.emptyText',
    'access.pending',
    'access.required',
    'access.emailFailed',
    'access.verificationSent',
    'access.googleCanceled',
    'access.googleMissingConfig',
    'access.googleFailed',
    'passkey.unsupported',
    'passkey.canceled',
    'passkey.failed',
    'unlock.biometricBtn',
    'unlock.biometricEnable',
    'unlock.biometricEnabled',
    'unlock.biometricDisable',
  ];

  for (const key of errorKeys) {
    const en = translate('en', key);
    const ar = translate('ar', key);
    assert.notEqual(en, key, `Missing English translation for ${key}`);
    assert.notEqual(ar, key, `Missing Arabic translation for ${key}`);
    assert.notEqual(en, ar, `Arabic translation for ${key} should be localized`);
  }
});

test('createBackgroundController initializes with default parameters in MV3 Service Worker context', async () => {
  const originalChrome = globalThis.chrome;
  const previousStorage = new Map();
  let registeredMessageListener = null;

  globalThis.chrome = {
    runtime: {
      id: 'hirz-test-extension',
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          registeredMessageListener = fn;
        },
      },
      getURL: rel => new URL(rel, new URL('dist-extension/', ROOT)).href,
    },
    alarms: {
      create() {},
      clear() {},
      onAlarm: { addListener() {} },
    },
    storage: {
      local: {
        async get(key) {
          return previousStorage.has(key) ? { [key]: previousStorage.get(key) } : {};
        },
        async set(values) {
          for (const [k, v] of Object.entries(values)) previousStorage.set(k, v);
        },
        async remove(key) {
          previousStorage.delete(key);
        },
      },
    },
  };

  try {
    const controller = createBackgroundController();
    assert.equal(typeof controller.handleMessage, 'function');
    const stateResult = await controller.handleMessage({ action: 'hirz:getState' });
    assert.equal(stateResult.ok, true);
    assert.equal(stateResult.state.unlocked, false);

    // Also verify bundled dist-extension/background.js registers cleanly when chrome.runtime.onMessage exists.
    const bundledUrl = new URL('dist-extension/background.js', ROOT).href + `?t=${Date.now()}`;
    await import(bundledUrl);
    assert.equal(typeof registeredMessageListener, 'function');
    const rpcResult = await new Promise(resolve =>
      registeredMessageListener({ action: 'hirz:getState' }, { id: 'hirz-test-extension' }, resolve),
    );
    assert.equal(rpcResult.ok, true);
    assert.equal(rpcResult.state.signedIn, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('launchGoogleOAuthIdToken and hirz:signInWithGoogle exchange id_token via signInWithCredential without apis.google.com', async () => {
  await assert.rejects(
    launchGoogleOAuthIdToken({ clientId: null, identity: {} }),
    error => error.key === 'access.googleMissingConfig',
  );

  const mockJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
  let capturedAuthUrl = '';
  const idToken = await launchGoogleOAuthIdToken({
    clientId: '857411635674-testclient.apps.googleusercontent.com',
    identity: {
      getRedirectURL: path => `https://test-ext.chromiumapp.org/${path}`,
      launchWebAuthFlow: async ({ url, interactive }) => {
        assert.equal(interactive, true);
        capturedAuthUrl = url;
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://accounts.google.com');
        assert.equal(parsed.searchParams.get('response_type'), 'id_token');
        const state = parsed.searchParams.get('state');
        return `https://test-ext.chromiumapp.org/oauth2#state=${state}&id_token=${mockJwt}`;
      },
    },
  });
  assert.equal(idToken, mockJwt);
  assert.match(capturedAuthUrl, /scope=openid\+email\+profile/);

  await assert.rejects(
    launchGoogleOAuthIdToken({
      clientId: '857411635674-testclient.apps.googleusercontent.com',
      identity: {
        getRedirectURL: () => 'https://test-ext.chromiumapp.org/oauth2',
        launchWebAuthFlow: async () => {
          throw new Error('The user did not approve access.');
        },
      },
    }),
    error => error.key === 'access.googleCanceled',
  );

  const fixture = makeFakeCipherFixture();
  const storageBackend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(storageBackend),
    saveVaultCache: cache => saveVaultCache(cache, storageBackend),
    clearVaultCache: () => clearVaultCache(storageBackend),
    loadPrefs: () => loadPrefs(storageBackend),
    savePrefs: prefs => savePrefs(prefs, storageBackend),
  };

  let currentUser = null;
  let receivedToken = null;
  const controller = createBackgroundController({
    storage,
    launchGoogleAuth: async () => mockJwt,
    getFirebase: () => ({
      identity: user => `hirz-bd58e:${user.uid}`,
      currentUser: () => currentUser,
      waitForAuthReady: async () => currentUser,
      signInWithGoogleToken: async token => {
        receivedToken = token;
        currentUser = { uid: 'google-uid-1', email: 'user@example.com', emailVerified: true };
        return { user: currentUser };
      },
      access: async () => ({ approved: true, admin: false }),
      getVault: async () => ({ header: fixture.header, nameEnvelope: fixture.nameEnvelope }),
      async *pull() {
        yield fixture.records;
      },
      signOut: async () => {
        currentUser = null;
      },
      verifyEmail: async () => {},
    }),
  });

  const signInRes = await controller.handleMessage({ action: 'hirz:signInWithGoogle' });
  assert.equal(signInRes.ok, true);
  assert.equal(receivedToken, mockJwt);
  assert.equal(signInRes.state.signedIn, true);
  assert.equal(signInRes.state.email, 'user@example.com');
  assert.equal(signInRes.state.hasCachedVault, true);
  assert.equal(signInRes.state.recordCount, null);
});

test('Unlock view hides exact encrypted record count metadata in English and Arabic', () => {
  for (const lang of ['en', 'ar']) {
    const statusWithTime = translate(lang, 'unlock.cachedStatus', { count: 167, time: 'just now' });
    const statusNoTime = translate(lang, 'unlock.cachedNoTime', { count: 167 });
    assert.doesNotMatch(statusWithTime, /\b167\b/, `${lang} unlock.cachedStatus must not reveal record count`);
    assert.doesNotMatch(statusNoTime, /\b167\b/, `${lang} unlock.cachedNoTime must not reveal record count`);
  }
});

test('WebAuthn PRF biometric wrapping and unlocking works end-to-end with real WASM and clears on disable/signOut', async () => {
  const wasmBytes = await readFile(new URL('web/wasm/vault_bg.wasm', ROOT));
  await initWasm(wasmBytes);

  const masterPassword = 'correct horse battery staple biometric test';
  const session = VaultSession.create(encoder.encode(masterPassword));
  const header = JSON.parse(session.headerJson());
  const recordId = newRecordId();
  const envelope = JSON.parse(
    session.sealRecord(
      recordId,
      1,
      encoder.encode(JSON.stringify({
        type: 'password',
        title: 'Biometric Test Entry',
        username: 'bio@example.com',
        password: 'super-secret-bio-password',
      })),
    ),
  );
  session.lock();
  session.free();

  const storageBackend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(storageBackend),
    saveVaultCache: cache => saveVaultCache(cache, storageBackend),
    clearVaultCache: () => clearVaultCache(storageBackend),
    saveBiometricEnrollment: bio => saveBiometricEnrollment(bio, storageBackend),
    clearBiometricEnrollment: () => clearBiometricEnrollment(storageBackend),
    loadPrefs: () => loadPrefs(storageBackend),
    savePrefs: prefs => savePrefs(prefs, storageBackend),
  };

  await saveVaultCache({
    account: { uid: 'uid-bio', email: 'bio@example.com', cloud: 'hirz-bd58e:uid-bio', lastSyncAt: Date.now() },
    header,
    nameEnvelope: null,
    cursor: null,
    records: [{ id: recordId, envelope, updatedAt: { seconds: 10, nanoseconds: 0 } }],
  }, storageBackend);

  const alarms = { created: [], cleared: [], async create(n, i) { this.created.push({ n, i }); }, async clear(n) { this.cleared.push(n); } };
  const sessionManager = createSessionManager({ alarms });
  let currentUser = { uid: 'uid-bio', email: 'bio@example.com', emailVerified: true };
  const controller = createBackgroundController({
    storage,
    sessionManager,
    getFirebase: () => ({
      identity: u => `hirz-bd58e:${u.uid}`,
      currentUser: () => currentUser,
      waitForAuthReady: async () => currentUser,
      signOut: async () => { currentUser = null; },
    }),
  });

  // Unlock with master password first
  const unlockRes = await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword });
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.state.biometricEnabled, false);
  assert.equal(unlockRes.state.recordCount, 1);

  // Wrong master password rejected before/during biometric verification
  const badVerify = await controller.handleMessage({ action: 'hirz:verifyMasterPassword', masterPassword: 'wrong-master-password' });
  assert.equal(badVerify.ok, false);
  const okVerify = await controller.handleMessage({ action: 'hirz:verifyMasterPassword', masterPassword });
  assert.equal(okVerify.ok, true);

  // Enroll biometric wrapping with a 32-byte PRF output
  const toB64Url = bytes => Buffer.from(bytes).toString('base64url');
  const prfSecretBytes = new Uint8Array(32).fill(42);
  const prfSecretB64 = toB64Url(prfSecretBytes);
  const credentialIdB64 = toB64Url(new Uint8Array(24).fill(9));
  const saltB64 = toB64Url(new Uint8Array(32).fill(5));

  const enrollRes = await controller.handleMessage({
    action: 'hirz:enrollBiometric',
    masterPassword,
    credentialId: credentialIdB64,
    salt: saltB64,
    prfSecret: prfSecretB64,
  });
  assert.equal(enrollRes.ok, true);
  assert.equal(enrollRes.state.biometricEnabled, true);

  // Verify storage contains ONLY wrapped envelope, never plaintext PRF secret or master password
  const dumpedStorage = JSON.stringify(await storageBackend.get('hirz:vaultCache'));
  assert.doesNotMatch(dumpedStorage, new RegExp(prfSecretB64));
  assert.doesNotMatch(dumpedStorage, /correct horse battery staple/);
  assert.doesNotMatch(dumpedStorage, /super-secret-bio-password/);

  // Lock vault -> metadata count hidden while locked, biometricEnabled remains true
  const lockRes = await controller.handleMessage({ action: 'hirz:lockVault' });
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.state.unlocked, false);
  assert.equal(lockRes.state.recordCount, null);
  assert.equal(lockRes.state.biometricEnabled, true);

  // Retrieve WebAuthn params for assertion
  const paramsRes = await controller.handleMessage({ action: 'hirz:getBiometricParams' });
  assert.equal(paramsRes.ok, true);
  assert.equal(paramsRes.credentialId, credentialIdB64);
  assert.equal(paramsRes.salt, saltB64);

  // Wrong PRF secret fails to unwrap
  const wrongBioRes = await controller.handleMessage({
    action: 'hirz:unlockWithBiometric',
    prfSecret: toB64Url(new Uint8Array(32).fill(99)),
  });
  assert.equal(wrongBioRes.ok, false);

  // Valid PRF secret unlocks immediately and decrypts vault entries
  const bioUnlockRes = await controller.handleMessage({
    action: 'hirz:unlockWithBiometric',
    prfSecret: prfSecretB64,
  });
  assert.equal(bioUnlockRes.ok, true);
  assert.equal(bioUnlockRes.state.unlocked, true);

  const listRes = await controller.handleMessage({ action: 'hirz:listItems' });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.items[0].title, 'Biometric Test Entry');

  const passRes = await controller.handleMessage({ action: 'hirz:getItemField', id: recordId, field: 'password' });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.value, 'super-secret-bio-password');

  // Disabling biometric removes enrollment cleanly
  const disableRes = await controller.handleMessage({ action: 'hirz:disableBiometric' });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.state.biometricEnabled, false);

  await controller.handleMessage({ action: 'hirz:lockVault' });
  const afterDisableRes = await controller.handleMessage({
    action: 'hirz:unlockWithBiometric',
    prfSecret: prfSecretB64,
  });
  assert.equal(afterDisableRes.ok, false);

  // Re-enroll and verify signOut wipes biometric enrollment cleanly
  await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword });
  await controller.handleMessage({
    action: 'hirz:enrollBiometric',
    masterPassword,
    credentialId: credentialIdB64,
    salt: saltB64,
    prfSecret: prfSecretB64,
  });
  const signOutRes = await controller.handleMessage({ action: 'hirz:signOut' });
  assert.equal(signOutRes.ok, true);
  assert.equal(signOutRes.state.biometricEnabled, false);
  assert.equal(await loadVaultCache(storageBackend), null);
});
