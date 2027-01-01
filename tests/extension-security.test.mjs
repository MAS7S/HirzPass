import assert from 'node:assert/strict';
import { isDeepStrictEqual, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { dispatchCommand, installMenus } from '../extension/src/background/commands.js';
import { relyingParty } from '../extension/src/background/passkeys.js';
import { isRelatedOrigin } from '../extension/src/background/related-origins.js';
import { sendRuntimeMessage } from '../extension/src/content/index.js';
import { publicCredential } from '../extension/src/content/passkey-main.js';
import { VaultSession, newRecordId } from '../web/wasm/vault.js';
import { VaultUiError } from '../web/src/errors.js';
import { readGoogleClientId } from '../scripts/extension-google-client.mjs';
import {
  CLIPBOARD_CLEAR_ALARM,
  createBackgroundController,
  launchGoogleOAuthIdToken,
} from '../extension/src/background/index.js';
import {
  generatePasswordValue,
  initWasm,
  lockSession,
  openName,
  openRecordTotpCode,
  unlockSession,
} from '../extension/src/core/crypto.js';
import { findMatchingItems, getRegistrableDomain, matchPageUrl, parseMatchUrl } from '../extension/src/core/domain-match.js';
import { AUTO_LOCK_ALARM, createSessionManager } from '../extension/src/core/session-manager.js';
import { createSharedStore } from '../extension/src/core/shared-store.js';
import {
  clearBiometricEnrollment,
  clearVaultCache,
  loadPrefs,
  loadVaultCache,
  saveBiometricEnrollment,
  savePrefs,
  saveVaultCache,
} from '../extension/src/core/storage.js';
import { clearSystemClipboard, writeSystemClipboard } from '../extension/src/offscreen/index.js';
import { classifyInput, findRelatedFields, offersLogin, prepareFill, scanLoginInputs } from '../extension/src/content/detector.js';
import { createAutofillOverlay } from '../extension/src/content/overlay.js';
import { createSaveDetector } from '../extension/src/content/save-detector.js';
import { errorType, unlockWithFingerprint } from '../extension/src/popup/biometric.js';
import { translate } from '../extension/src/popup/i18n.js';
import { SESSION_CHANGED } from '../extension/src/popup/rpc.js';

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

test('manifest.json enforces MV3, minimal Phase 2 permissions, commands, and strict CSP', async () => {
  const manifest = JSON.parse(await readFile(new URL('extension/manifest.json', ROOT), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, [
    'storage',
    'alarms',
    'identity',
    'activeTab',
    'offscreen',
    'clipboardWrite',
    'nativeMessaging',
    'contextMenus',
    'favicon',
  ]);
  assert.equal(manifest.host_permissions, undefined);
  const sites = ['https://*/*', 'http://localhost/*'];
  assert.deepEqual(manifest.web_accessible_resources, [{ resources: ['passkey.html'], matches: sites }]);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.background?.service_worker, 'background.js');
  assert.equal(manifest.background?.type, 'module');
  assert.equal(manifest.action?.default_popup, 'popup.html');

  assert.deepEqual(manifest.content_scripts, [
    { matches: sites, js: ['passkey-main.js'], run_at: 'document_start', world: 'MAIN' },
    { matches: sites, js: ['passkey-bridge.js'], run_at: 'document_start', world: 'ISOLATED' },
    {
      matches: ['https://*/*', 'http://*/*'],
      js: ['content.js'],
      run_at: 'document_idle',
      all_frames: true,
      match_about_blank: false,
    },
  ]);

  assert.equal(manifest.commands?.['hirz-quick-fill']?.suggested_key?.default, 'Ctrl+Shift+L');
  assert.equal(manifest.commands?.['hirz-quick-fill']?.suggested_key?.mac, 'Command+Shift+L');

  const csp = manifest.content_security_policy?.extension_pages ?? '';
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(
    csp,
    /connect-src 'self' https:\/\/identitytoolkit\.googleapis\.com https:\/\/securetoken\.googleapis\.com https:\/\/firestore\.googleapis\.com/,
  );
  // The background worker may read this address of other websites. The pages may not, see the test of the built files.
  const lists = ' https://*/.well-known/webauthn;';
  assert.ok(csp.endsWith(lists));
  assert.doesNotMatch(csp.slice(0, -lists.length), /'unsafe-inline'|'unsafe-eval'|\*/);
  assert.equal(manifest.host_permissions, undefined);
});

test('extension source files contain no XSS sinks, inline scripts, console logging, or network calls in content scripts', async () => {
  const offscreenHtml = await readFile(new URL('extension/offscreen.html', ROOT), 'utf8');
  assert.doesNotMatch(offscreenHtml, /<script(?![^>]*\bsrc="offscreen\.js")[^>]*>/i);
  assert.doesNotMatch(offscreenHtml, /\son[a-z]+\s*=/i);

  const bridgeHtml = await readFile(new URL('extension/unlock-bridge.html', ROOT), 'utf8');
  assert.doesNotMatch(bridgeHtml, /<script(?![^>]*\bsrc="unlock-bridge\.js")[^>]*>/i);
  assert.doesNotMatch(bridgeHtml, /\son[a-z]+\s*=/i);

  const jsPaths = [
    'extension/src/background/commands.js',
    'extension/src/background/passkeys.js',
    'extension/src/background/passkey-ports.js',
    'extension/src/background/related-origins.js',
    'extension/src/content/passkey-main.js',
    'extension/src/content/passkey-bridge.js',
    'extension/src/content/passkey-prompt.js',
    'extension/src/background/index.js',
    'extension/src/bridge/index.js',
    'extension/src/core/config.js',
    'extension/src/core/crypto.js',
    'extension/src/core/domain-match.js',
    'extension/src/core/firebase-sync.js',
    'extension/src/core/session-manager.js',
    'extension/src/core/storage.js',
    'extension/src/offscreen/index.js',
    'extension/src/popup/biometric.js',
    'extension/src/popup/i18n.js',
    'extension/src/app/bytes.js',
    'extension/src/app/crypto-session.js',
    'extension/src/app/draft.js',
    'extension/src/app/element.js',
    'extension/src/app/extension-settings.js',
    'extension/src/app/firebase-auth.js',
    'extension/src/app/passkey.js',
    'extension/src/app/site.js',
    'extension/src/app/vault-store.js',
    'extension/src/core/shared-store.js',
    'extension/src/popup/rpc.js',
    'extension/src/content/detector.js',
    'extension/src/content/overlay.js',
    'extension/src/content/save-detector.js',
    'extension/src/content/save-banner.js',
    'extension/src/content/index.js',
  ];

  for (const rel of jsPaths) {
    const src = await readFile(new URL(rel, ROOT), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/, `${rel} contains DOM XSS sink`);
    assert.doesNotMatch(src, /\beval\s*\(|\bnew\s+Function\b/, `${rel} contains dynamic code eval`);
    // The one line that may be logged names the type of a failed fingerprint unlock and nothing else.
    const logged = rel === 'extension/src/popup/biometric.js'
      ? src.replace('console.warn(`HirzPass fingerprint unlock: ${type}`)', '') : src;
    assert.doesNotMatch(logged, /\bconsole\b/, `${rel} logs to console`);
    assert.doesNotMatch(src, /\bsessionStorage\b/, `${rel} touches sessionStorage`);
    assert.doesNotMatch(src, /apis\.google\.com/, `${rel} references apis.google.com`);
    if (rel !== 'extension/src/popup/rpc.js') {
      assert.doesNotMatch(src, /\blocalStorage\b/, `${rel} touches localStorage`);
    }
    if (rel.startsWith('extension/src/content/')) {
      assert.doesNotMatch(src, /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/, `${rel} makes network calls`);
    }
  }
});

function sharedSession({ time = { now: 0 }, minutes = 5 } = {}) {
  const seen = { awake: 0, announced: 0, alarms: [], locked: 0 };
  const sessions = createSessionManager({
    alarms: { create: async (_name, info) => { seen.alarms.push(info.when); }, clear: async () => {} },
    now: () => time.now,
    initialAutoLockMinutes: minutes,
    crypto: {
      initWasm: async () => {}, lockSession: vault => { if (vault) seen.locked++; }, openName: async () => '',
      unlockSession: async () => ({ isUnlocked: () => true }),
    },
    keepAwake: () => { seen.awake++; return () => { seen.awake--; }; },
    announce: () => { seen.announced++; },
  });
  return { sessions, seen, time };
}

test('the worker stays awake only while the vault is open, and every change is announced', async () => {
  const { sessions, seen } = sharedSession();
  assert.equal(seen.awake, 0);
  await sessions.unlock('fixture', { vaultId: 'v' });
  await sessions.unlock('fixture', { vaultId: 'v' });
  assert.equal(seen.awake, 1);
  const announced = seen.announced;
  assert.ok(announced >= 2);
  await sessions.lock('manual');
  assert.equal(seen.awake, 0);
  assert.equal(seen.announced, announced + 1);
  await sessions.lock('manual');
  assert.equal(seen.announced, announced + 1);
});

test('the auto-lock time counts even when the alarm is late', async () => {
  const { sessions, seen, time } = sharedSession({ minutes: 5 });
  await sessions.unlock('fixture', { vaultId: 'v' });
  time.now = 5 * 60_000 - 1;
  assert.equal(sessions.isUnlocked(), true);
  time.now += 1;
  assert.equal(sessions.isUnlocked(), false);
  assert.equal(sessions.getStatus().lockReason, 'timeout');
  // Neither activity nor a longer time brings an expired session back.
  assert.equal(await sessions.touchActivity(), false);
  await sessions.setAutoLockMinutes(30);
  assert.equal(sessions.isUnlocked(), false);
  assert.equal(seen.alarms.length, 1);
  assert.equal(seen.locked, 1);
  assert.equal(seen.awake, 0);
});

test('only the last closed window locks the vault', async t => {
  const { sessions } = sharedSession();
  const before = globalThis.chrome;
  t.after(() => { globalThis.chrome = before; });
  let windows = [{ id: 2 }];
  globalThis.chrome = { windows: { getAll: async () => windows } };
  const controller = createBackgroundController({ sessionManager: sessions, clearClipboard: async () => true });
  await sessions.unlock('fixture', { vaultId: 'v' });
  await controller.handleWindowRemoved(1);
  assert.equal(sessions.isUnlocked(), true);
  windows = [];
  await controller.handleWindowRemoved(2);
  assert.equal(sessions.isUnlocked(), false);
});

test('a failed fingerprint unlock logs the type of the error, never its message', async t => {
  assert.equal(errorType(new DOMException('secret detail', 'NotAllowedError')), 'NotAllowedError');
  assert.equal(errorType(new Error('secret detail')), 'Error');
  assert.equal(errorType(new Error('passkey.failed')), 'passkey.failed');
  assert.equal(errorType(Object.assign(new Error('x'), { name: 'my secret' })), 'Error');
  assert.equal(errorType(null), 'Error');
  const lines = [];
  t.mock.method(console, 'warn', line => lines.push(line));
  const answers = {
    'hirz:getBiometricParams': { ok: true, provider: 'native' },
    'hirz:unlockBiometricInline': { ok: false, errorKey: 'passkey.failed', errorType: 'passkey.windowsFailed' },
  };
  const asked = [];
  const result = await unlockWithFingerprint(async action => { asked.push(action); return answers[action]; });
  assert.deepEqual(result, { ok: false, errorKey: 'passkey.failed' });
  assert.deepEqual(asked, Object.keys(answers));
  assert.deepEqual(lines, ['HirzPass fingerprint unlock: passkey.windowsFailed']);
});

test('storage.js rejects plaintext/forbidden secret keys in cache, outbox, and prefs', async () => {
  const backend = createMemoryStorageBackend();
  const valid = makeFakeCipherFixture();

  const saved = await saveVaultCache(valid, backend);
  assert.equal(saved.header.vaultId, valid.header.vaultId);
  assert.equal(saved.records.length, 1);

  const loaded = await loadVaultCache(backend);
  assert.deepEqual(loaded, saved);

  const withOutbox = await saveVaultCache({
    ...valid,
    outbox: [{
      id: 'rec-1',
      revision: 1,
      envelope: valid.records[0].envelope,
      parent: null,
    }],
  }, backend);
  assert.equal(withOutbox.outbox?.length, 1);
  const [row] = valid.records;
  await assert.rejects(saveVaultCache({
    ...valid, records: [{ ...row, conflict: { envelope: row.envelope, password: 'forbidden' } }],
  }, backend), /error.localSyncFormat/);

  const prefs = await savePrefs({ autoLockMinutes: 15, language: 'ar', theme: 'dark' }, backend);
  assert.deepEqual(prefs, { autoCopyTotp: true, passkeysEnabled: true, autoLockMinutes: 15, language: 'ar', theme: 'dark' });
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
      saveVaultCache(
        {
          ...valid,
          outbox: [{ id: 'rec-1', revision: 1, envelope: valid.records[0].envelope, parent: null, [secretKey]: 'leak' }],
        },
        backend,
      ),
      { key: 'error.localSyncFormat' },
      `Expected outbox forbidden key ${secretKey} to be rejected`,
    );
    await assert.rejects(
      savePrefs({ autoLockMinutes: 5, language: 'en', theme: 'system', [secretKey]: 'leak' }, backend),
      { key: 'error.localSyncFormat' },
      `Expected prefs forbidden key ${secretKey} to be rejected`,
    );
  }
});

test('domain-match.js enforces exact origin matching, public suffix isolation, and anti-phishing protections', () => {
  assert.equal(getRegistrableDomain('login.github.com'), 'github.com');
  assert.equal(getRegistrableDomain('portal.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(getRegistrableDomain('auth.bank.com.sa'), 'bank.com.sa');
  assert.equal(getRegistrableDomain('victim.github.io'), 'victim.github.io');
  assert.equal(getRegistrableDomain('app.web.app'), 'app.web.app');
  assert.equal(getRegistrableDomain('bucket.s3.amazonaws.com'), 'bucket.s3.amazonaws.com');

  const githubItem = { id: 'gh', title: 'GitHub', url: 'https://github.com/login', websites: [] };
  const exact = matchPageUrl('https://github.com/sessions/two-factor', githubItem);
  assert.equal(exact?.matchType, 'exact');

  const wwwMatch = matchPageUrl('https://www.github.com/login', githubItem);
  assert.equal(wwwMatch, null);

  const subMatch = matchPageUrl('https://gist.github.com/auth', githubItem);
  assert.equal(subMatch, null);

  // Subdomain phishing must NEVER match
  assert.equal(matchPageUrl('https://github.com.evil.com/login', githubItem), null);
  assert.equal(matchPageUrl('https://evil-github.com/login', githubItem), null);

  // Scheme downgrade includes loopback
  assert.equal(matchPageUrl('http://github.com/login', githubItem), null);
  const localItem = { id: 'loc', title: 'Local', url: 'https://localhost:3000/login', websites: [] };
  assert.equal(matchPageUrl('http://localhost:3000/login', localItem), null);

  // Shared PaaS / multi-part suffix isolation
  const paasItem = { id: 'paas', title: 'MyApp', url: 'https://victim.web.app/login', websites: [] };
  assert.equal(matchPageUrl('https://victim.web.app/auth', paasItem)?.matchType, 'exact');
  assert.equal(matchPageUrl('https://attacker.web.app/login', paasItem), null);
  assert.equal(matchPageUrl('https://web.app/login', paasItem), null);

  const ukItem = { id: 'uk', title: 'BBC', url: 'https://account.bbc.co.uk', websites: [] };
  assert.equal(matchPageUrl('https://www.bbc.co.uk/signin', ukItem), null);
  assert.equal(matchPageUrl('https://evil.co.uk/signin', ukItem), null);

  // IPv4 exactness & unsafe scheme/credentialed URL rejection
  const ipItem = { id: 'ip', title: 'Router', url: 'http://192.168.1.1/login', websites: [] };
  assert.equal(matchPageUrl('http://192.168.1.1/', ipItem)?.matchType, 'exact');
  assert.equal(matchPageUrl('http://192.168.1.2/', ipItem), null);
  assert.equal(parseMatchUrl('javascript:alert(1)'), null);
  assert.equal(parseMatchUrl('file:///etc/passwd'), null);
  assert.equal(parseMatchUrl('https://user:pass@github.com/login'), null);

  // Only active, exact origins are shown
  const ranked = findMatchingItems('https://gist.github.com', [
    { id: '1', title: 'Main', url: 'https://github.com', favorite: true, trashed: false },
    { id: '2', title: 'Gist', url: 'https://gist.github.com', favorite: false, trashed: false },
    { id: '3', title: 'Trashed', url: 'https://gist.github.com', favorite: true, trashed: true },
  ]);
  assert.deepEqual(ranked.map(r => r.item.id), ['2']);
});

test('saved bare hosts default to HTTPS and keep the precise host and port', () => {
  const item = { url: 'EXAMPLE.com:8443/login', websites: ['Bücher.example', 'site.test:443'] };
  for (const page of ['https://example.com:8443', 'https://xn--bcher-kva.example', 'https://site.test/path']) {
    assert.equal(matchPageUrl(page, item)?.matchType, 'exact', page);
  }
  for (const page of ['http://example.com:8443', 'https://example.com', 'https://www.example.com:8443',
    'https://example.com:8444', 'http://site.test', 'https://site.test.', 'site.test']) {
    assert.equal(matchPageUrl(page, item), null, page);
  }
  for (const url of ['javascript:example.com', 'site.test:abc', 'site.test:65536', 'name@site.test',
    'https:site.test', 'https:///site.test', 'https://*', 'https://.site.test', '-site.test', '127.1',
    'https://site.test\\@evil.test', 'https://site.test:']) {
    assert.equal(parseMatchUrl(url, { allowBareDomain: true }), null, url);
  }
});

test('origin policy rejects port changes, implicit upgrades and private suffixes', () => {
  for (const [page, url] of [
    ['https://site.test:8443', 'https://site.test'],
    ['https://example.com', 'http://example.com'],
    ['https://[::1]:8001', 'https://[::1]:8000'],
    ['https://a.pages.dev', 'https://b.pages.dev'],
    ['https://surge.sh', 'https://surge.sh'],
  ]) assert.equal(matchPageUrl(page, { url }), null, page);
  assert.ok(matchPageUrl('http://localhost:8080/path', { url: 'http://localhost:8080' }));
  assert.ok(matchPageUrl('https://auth.example.com', { url: 'example.com', websites: ['auth.example.com'] }));
});

test('background controller + sessionManager + real WASM enforce zero-knowledge unlock, field scoping, TOTP, generator, auto-lock, and signOut', async () => {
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
          totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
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

  let clearClipboardCalls = 0;
  const controller = createBackgroundController({
    getFirebase: () => ({
      waitForAuthReady: async () => ({ uid: 'uid-1', email: 'octocat@example.com' }),
      signOut: async () => {},
    }),
    storage,
    sessionManager,
    alarms,
    clearClipboard: async () => {
      clearClipboardCalls += 1;
      return true;
    },
    now: () => 59_000,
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
  assert.equal(summary.hasTotp, true);
  assert.equal('password' in summary, false);
  assert.equal('totp' in summary, false);
  assert.equal('notes' in summary, false);
  assert.equal('cardNumber' in summary, false);
  assert.equal('customFields' in summary, false);

  const totpRes = await controller.handleMessage({ action: 'hirz:getTotpCode', id: loginId });
  assert.equal(totpRes.ok, true);
  assert.equal(totpRes.code, '287082'); // RFC 6238 SHA-1 vector at t=59s
  assert.equal(totpRes.period, 30);
  assert.equal(totpRes.remainingSeconds, 1);

  const directTotp = await openRecordTotpCode(sessionManager.getSession(), loginId, loginEnvelope, 59_000);
  assert.equal(directTotp.code, '287082');

  const genRes = await controller.handleMessage({
    action: 'hirz:generatePassword',
    length: 24,
    uppercase: true,
    lowercase: false,
    digits: true,
    symbols: false,
  });
  assert.equal(genRes.ok, true);
  assert.equal(genRes.password.length, 24);
  assert.match(genRes.password, /^[A-Z0-9]{24}$/);
  await assert.rejects(
    generatePasswordValue({ length: 6, uppercase: true, lowercase: true, digits: true, symbols: true }),
    { key: 'error.inputLength' },
  );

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

  // Clipboard 30s auto-clear schedule + alarm + lock clear
  await controller.handleMessage({ action: 'hirz:scheduleClipboardClear' });
  assert.ok(alarmCalls.some(c => c.op === 'create' && c.name === CLIPBOARD_CLEAR_ALARM && c.info?.delayInMinutes === 0.5));
  assert.equal(controller.isClipboardDirty(), true);
  await controller.handleAlarm({ name: CLIPBOARD_CLEAR_ALARM });
  assert.equal(clearClipboardCalls, 1);
  assert.equal(controller.isClipboardDirty(), false);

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

  const reunlock = await controller.handleMessage({
    action: 'hirz:unlockVault',
    masterPassword: masterPhrase,
  });
  assert.equal(reunlock.ok, true);

  await controller.handleMessage({ action: 'hirz:scheduleClipboardClear' });
  const signOutRes = await controller.handleMessage({ action: 'hirz:signOut' });
  assert.equal(signOutRes.ok, true);
  assert.equal(clearClipboardCalls, 2);
  assert.equal(signOutRes.state.signedIn, false);
  assert.equal(signOutRes.state.unlocked, false);
  assert.equal(signOutRes.state.hasCachedVault, false);
  assert.equal(await storage.loadVaultCache(), null);
});

// Exercise the real encrypted cache and WASM records with Firestore's compare-and-set contract.
async function syncFixture(t, passkey, { pendingCreate = false, legacy = false, further } = {}) {
  await initWasm(await readFile(new URL('web/wasm/vault_bg.wasm', ROOT)));
  const vault = VaultSession.create(encoder.encode('extension sync fixture master password'));
  const header = JSON.parse(vault.headerJson());
  const id = newRecordId();
  const account = makeFakeCipherFixture().account;
  const item = { type: 'password', title: 'Original', username: 'alice', password: passkey ? '' : 'private-value' };
  if (passkey) {
    const { credentialId, sealedKey } = JSON.parse(vault.createSitePasskey(id, 'example.com', -7));
    item.siteKey = { id: credentialId, keyId: id, rp: 'example.com', sealedKey, handle: 'YWxpY2U' };
  }
  const seal = (revision, title) => JSON.parse(vault.sealRecord(id, revision,
    encoder.encode(JSON.stringify({ ...item, title }))));
  const parent = pendingCreate ? null : seal(5, 'Original');
  const envelope = legacy ? seal(8, 'Legacy edit') : parent ?? seal(1, 'Original');
  const backend = createMemoryStorageBackend();
  const storage = {
    loadPrefs: () => loadPrefs(backend), loadVaultCache: () => loadVaultCache(backend),
    saveVaultCache: cache => saveVaultCache(cache, backend),
    clearVaultCache: () => clearVaultCache(backend),
  };
  await storage.saveVaultCache({
    account, header, records: [{ id, envelope }],
    outbox: pendingCreate || legacy ? [{ id, envelope, revision: envelope.revision, parent }] : [],
  });
  if (further) { // As shared-store.js tells it. The old storage of these tests does not know further vaults.
    for (const name of ['loadVaultCache', 'saveVaultCache']) {
      const answer = storage[name];
      storage[name] = async (...args) => { const saved = await answer(...args); return saved && { ...saved, further }; };
    }
  }
  const sessions = createSessionManager({ crypto: { initWasm, unlockSession: async () => vault, lockSession } });
  t.after(() => sessions.lock());
  await sessions.unlock('fixture', header);
  const writes = [];
  const fb = {
    online: false, remote: parent,
    user: account, identity: user => user.cloud, waitForAuthReady: async () => fb.user,
    signOut: async () => { fb.user = null; },
    access: async () => ({ approved: true }), getVault: async () => ({ header }),
    async write(uid, currentHeader, op) {
      if (!this.online) throw Object.assign(new Error('offline'), { code: 'unavailable' });
      writes.push(structuredClone(op));
      if (isDeepStrictEqual(this.remote, op.parent)) {
        if (op.revision !== (this.remote?.revision ?? 0) + 1 || op.envelope.revision !== op.revision) {
          throw Object.assign(new Error('invalid revision'), { code: 'permission-denied' });
        }
        this.remote = op.envelope;
      }
      return { id, envelope: this.remote };
    },
    async *pull() {
      if (this.remote) yield [{ id, envelope: this.remote, updatedAt: { seconds: 200, nanoseconds: 0 } }];
    },
  };
  const controller = createBackgroundController({ storage, sessionManager: sessions, getFirebase: () => fb });
  const edit = (title, recordId = id) => controller.handleMessage({
    action: 'hirz:saveItem', id: recordId, title, username: item.username,
    password: passkey ? '' : 'private-value-' + title,
  });
  function checkRecord(encrypted, title) {
    const bytes = vault.openRecord(id, JSON.stringify(encrypted));
    try {
      const record = JSON.parse(new TextDecoder().decode(bytes));
      assert.equal(record.title, title);
      assert.equal(record.password, passkey || title === 'Cloud edit' ? item.password : 'private-value-' + title);
      assert.deepEqual(record.siteKey, item.siteKey);
    } finally { bytes.fill(0); }
  }
  const send = (action, payload, sender) => controller.handleMessage({ action, ...payload }, sender);
  return { fb, writes, edit, parent, seal, checkRecord, cache: storage.loadVaultCache, send, storage,
    signOut: () => send('hirz:signOut'),
    resolve: (pending, choice, extra) => send('hirz:resolvePending', { token: pending.token, choice, ...extra }),
    list: () => controller.handleMessage({ action: 'hirz:listItems' }),
    sync: () => controller.handleMessage({ action: 'hirz:syncVault' }) };
}

for (const passkey of [false, true]) {
  const kind = passkey ? 'passkey' : 'password';
  for (const pendingCreate of [false, true]) {
    test(`extension sync: ${kind} offline edits coalesce above ${pendingCreate ? 'a pending creation' : 'the confirmed revision'}`, async t => {
      const { edit, fb, cache, sync, writes, parent, checkRecord } = await syncFixture(t, passkey, { pendingCreate });
      for (const title of ['First', 'Second', 'Latest']) {
        const result = await edit(title);
        assert.equal(result.ok, true);
        assert.equal(result.synced, false);
      }
      const queued = await cache();
      assert.equal(queued.outbox.length, 1);
      assert.deepEqual(queued.outbox[0].parent, parent);
      fb.online = true;
      const result = await sync();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].revision, pendingCreate ? 1 : 6);
      assert.equal(result.ok, true);
      assert.equal((await cache()).outbox, undefined);
      checkRecord(fb.remote, 'Latest');
    });
  }

  for (const direct of [true, false]) {
    test(`extension sync: ${kind} retains both versions on ${direct ? 'immediate save' : 'reconnection'} conflict`, async t => {
      const { edit, fb, cache, sync, list, parent, seal, checkRecord } = await syncFixture(t, passkey);
      fb.remote = seal(6, 'Cloud edit');
      fb.online = direct;
      const local = await edit('Local edit');
      fb.online = true;
      const result = direct ? local : await sync();
      assert.equal(result.ok, false);
      assert.equal(result.errorKey, 'error.syncConflict');
      assert.equal((await list()).hasSyncConflict, true);
      assert.notEqual(result.synced, true);
      assert.equal((await sync()).ok, false);
      const saved = await cache();
      assert.deepEqual(saved.outbox[0].parent, parent);
      assert.deepEqual(saved.outbox[0].envelope, saved.records[0].envelope);
      assert.deepEqual(saved.records[0].conflict.envelope, fb.remote);
      assert.equal(saved.account.lastSyncAt, makeFakeCipherFixture().account.lastSyncAt);
      assert.doesNotMatch(JSON.stringify(saved), /Local edit|Cloud edit|private-value|sealedKey|siteKey/);
      checkRecord(saved.records[0].envelope, 'Local edit');
      checkRecord(saved.records[0].conflict.envelope, 'Cloud edit');
      // A later exact acknowledgement can clear the pending operation, even after a lost reply.
      fb.remote = saved.outbox[0].envelope;
      assert.equal((await sync()).ok, true);
      const confirmed = await cache();
      assert.equal(confirmed.outbox, undefined);
      assert.equal(confirmed.records[0].conflict, undefined);
      assert.equal((await list()).hasSyncConflict, false);
    });
  }
}

for (const further of [false, true]) {
  const name = further ? 'a further cloud vault' : 'the first cloud vault';
  test(`extension sync: ${name} is asked and written in its own place only`, async t => {
    const { fb, edit, sync, cache } = await syncFixture(t, false, { further });
    const { header } = await cache();
    const own = [fb.user.uid, further ? header.vaultId : undefined];
    const places = [];
    const { getVault, write, pull } = fb;
    fb.getVault = (uid, id) => { places.push([uid, id]); return getVault(); };
    fb.write = (uid, parent, op, id) => { places.push([uid, id]); return write.call(fb, uid, parent, op); };
    fb.pull = (uid, cursor, id) => { places.push([uid, id]); return pull.call(fb); };
    fb.online = true;
    assert.equal((await edit('Saved at once')).synced, true);
    assert.equal((await sync()).ok, true);
    assert.deepEqual(places, [own, own, own]);

    // Rules that do not know further vaults refuse only these, so nobody is told that the account has no access.
    const refuse = async () => { throw Object.assign(new Error('denied'), { code: 'permission-denied' }); };
    fb.write = refuse;
    const key = further ? 'error.sync' : 'access.pending';
    assert.equal((await edit('Refused')).errorKey, key);
    fb.getVault = refuse;
    assert.equal((await sync()).errorKey, key);
    assert.equal((await cache()).outbox.length, 1, 'the change stays here');
    assert.ok(fb.user, 'the account stays signed in');
    fb.access = async () => ({ approved: false });
    assert.equal((await sync()).errorKey, 'access.pending');
    assert.equal(fb.user, null, 'an access that is gone ends the sign-in as before');
  });
}

test('the background worker goes on with the vault that it saved, also when a page chooses another one meanwhile', async t => {
  globalThis.IDBKeyRange ??= { bound: first => first };
  t.after(() => { delete globalThis.IDBKeyRange; });
  const cloud = 'demo:alice';
  const header = mark => ({ version: 1, vaultId: mark.repeat(32), salt: 's', nonce: 'n', ciphertext: 'c' });
  const profiles = [{ id: 'family', header: header('a'), created: 1, owner: cloud, cloud },
    { id: 'work', header: header('b'), created: 2, owner: cloud, cloud, further: true }];
  const answer = result => { const request = { result }; setTimeout(() => request.onsuccess()); return request; };
  const stores = {
    vaults: { get: id => answer(profiles.find(item => item.id === id)),
      put: value => answer(profiles.splice(profiles.findIndex(item => item.id === value.id), 1, value)) },
    records: { getAll: () => answer([]) }, outbox: { getAll: () => answer([]) },
  };
  const values = {};
  const store = createSharedStore({ projectId: 'demo',
    backend: { get: async key => ({ [key]: values[key] }), set: async next => Object.assign(values, next), remove: async key => { delete values[key]; } },
    open: async () => ({ profiles: async () => profiles, run: (names, mode, work) => work(...names.map(name => stores[name])) }) });
  await store.useAccount({ uid: 'alice' });
  await store.useVault('work');
  const work = await store.loadVaultCache();
  assert.equal(work.further, true);
  await store.useVault('family');
  const saved = await store.saveVaultCache({ ...work, account: { ...work.account, lastSyncAt: 5 } });
  assert.equal(saved.header.vaultId, work.header.vaultId);
  assert.equal(saved.further, true);
  assert.deepEqual(profiles.map(item => item.lastSyncAt), [undefined, 5]);
  const family = await store.loadVaultCache();
  assert.equal(family.header.vaultId, 'a'.repeat(32));
  assert.equal('further' in family, false, 'a vault of before has no note');
});

/** Two cloud vaults of one account in the real store of the extension, over a small stand-in for IndexedDB. */
async function twoCloudVaults(t, rotation) {
  await initWasm(await readFile(new URL('../web/wasm/vault_bg.wasm', import.meta.url)));
  globalThis.IDBKeyRange ??= { bound: first => first };
  const cloud = 'demo:alice';
  const made = ['family master password', 'work master password'].map(master => {
    const vault = VaultSession.create(Buffer.from(master));
    t.after(() => vault.free());
    return { master, vault, header: JSON.parse(vault.headerJson()) };
  });
  const [family, work] = made;
  const profiles = [{ id: 'family', header: family.header, created: 1, owner: cloud, cloud },
    { id: 'work', header: work.header, created: 2, owner: cloud, cloud, further: true, ...(rotation && { rotation }) }];
  const records = new Map();
  const outbox = new Map();
  const answer = result => { const request = { result: structuredClone(result) }; setTimeout(() => request.onsuccess()); return request; };
  const table = rows => ({
    getAll: ([profile]) => answer([...rows.values()].filter(row => row.profile === profile)),
    get: key => answer(rows.get(key.join())),
    put: row => answer(rows.set([row.profile, row.id].join(), structuredClone(row)) && undefined),
    add: row => answer(rows.set([row.profile, row.id].join(), structuredClone(row)) && undefined),
    delete: key => answer(rows.delete((Array.isArray(key) ? key : []).join())),
  });
  const stores = { records: table(records), outbox: table(outbox), vaults: {
    get: id => answer(profiles.find(item => item.id === id)),
    put: value => answer(profiles.splice(profiles.findIndex(item => item.id === value.id), 1, value) && undefined),
  } };
  const values = { 'hirz:account': { uid: 'alice', scope: '' } };
  const sessions = createSessionManager();
  t.after(() => sessions.lock());
  const store = createSharedStore({ projectId: 'demo', openVaultId: () => sessions.getStatus().vaultId,
    backend: { get: async key => ({ [key]: values[key] }), set: async next => Object.assign(values, next), remove: async key => { delete values[key]; } },
    open: async () => ({ profiles: async () => structuredClone(profiles), run: (names, mode, run) => run(...names.map(name => stores[name])) }) });
  const user = { uid: 'alice', email: 'alice@example.test' };
  const writes = [];
  const fb = { identity: () => cloud, waitForAuthReady: async () => user, access: async () => ({ approved: true }), signOut: async () => {},
    getVault: async (uid, further) => ({ header: further ? work.header : family.header }),
    async *pull() {},
    write: async (uid, header, op, further) => { writes.push({ op, further }); return { id: op.id, envelope: op.envelope }; } };
  const controller = createBackgroundController({ sessionManager: sessions, getFirebase: () => fb,
    storage: { ...store, loadPrefs: async () => ({ autoLockMinutes: 5, language: 'en', theme: 'dark' }), savePrefs: async () => {} } });
  return { family, work, sessions, store, fb, writes, records, profiles, controller };
}

test('an item is never sealed for another vault than the open one', async t => {
  // A new master password waits for the server, so the open vault is not in the list of the worker.
  const { work, sessions, writes, records, controller } = await twoCloudVaults(t, { salt: 'new' });
  await sessions.unlock(work.master, work.header);
  const saved = await controller.handleMessage({ action: 'hirz:saveItem', title: 'Login', username: 'a', password: 'p' });
  assert.equal(saved.ok, false);
  assert.deepEqual([writes.length, records.size], [0, 0]);
  const synced = await controller.handleMessage({ action: 'hirz:syncVault' });
  assert.equal(synced.ok, false);
  assert.equal(sessions.getUnlockedHeader()?.vaultId, work.header.vaultId, 'the open vault stays open');
  assert.equal(records.size, 0);
});

test('a change is not saved when another vault opens at that moment', async t => {
  const { family, work, sessions, store, writes, records } = await twoCloudVaults(t);
  let meanwhile;
  const controller = createBackgroundController({ sessionManager: sessions, getFirebase: () => ({ waitForAuthReady: async () => null }),
    storage: { ...store, loadPrefs: async () => ({ autoLockMinutes: 5, language: 'en', theme: 'dark' }), savePrefs: async () => {},
      loadVaultCache: async () => { const cache = await store.loadVaultCache(); await meanwhile?.(); return cache; } } });
  await sessions.unlock(work.master, work.header);
  meanwhile = () => sessions.unlock(family.master, family.header);
  const saved = await controller.handleMessage({ action: 'hirz:saveItem', title: 'Login', username: 'a', password: 'p' });
  assert.equal(saved.ok, false);
  assert.deepEqual([writes.length, records.size], [0, 0]);
});

test('the vault that a page showed last stays the one in use for websites after it locks', async t => {
  const { family, sessions, store, controller } = await twoCloudVaults(t);
  assert.equal((await store.loadVaultCache()).based.profile, 'work', 'without a choice it is the newest one');
  await sessions.unlock(family.master, family.header);
  await store.keepOpenVault();
  await sessions.lock();
  assert.equal((await store.loadVaultCache()).based.profile, 'family');
  const opened = await controller.handleMessage({ action: 'hirz:unlockInline', masterPassword: family.master }, {
    id: 'hirzpass-test-extension', url: 'https://site.example/', origin: 'https://site.example', frameId: 0, tab: { id: 1, url: 'https://site.example/' } });
  assert.equal(opened.errorKey, undefined);
  assert.equal(sessions.getUnlockedHeader()?.vaultId, family.header.vaultId);
});

for (const [what, answer] of [['was deleted', () => null], ['has a new master password', header => ({ ...header, salt: 'AAAAAAAAAAAAAAAAAAAAAA' })]]) {
  test(`a vault that ${what} in the cloud does not lock another one that a page opened meanwhile`, async t => {
    const { family, work, sessions, store, fb, controller } = await twoCloudVaults(t);
    await store.useVault('work');
    fb.getVault = async () => {
      await sessions.unlock(family.master, family.header);
      return { header: answer(work.header) };
    };
    await controller.handleMessage({ action: 'hirz:syncVault' });
    assert.equal(sessions.getUnlockedHeader()?.vaultId, family.header.vaultId);
  });
}

test('a further cloud vault that another device deleted keeps its changes here and locks nothing', async t => {
  const { work, sessions, store, fb, records, controller } = await twoCloudVaults(t);
  await sessions.unlock(work.master, work.header);
  fb.getVault = async () => ({ header: null });
  fb.write = async () => { throw new VaultUiError('error.cloudMismatch'); };
  const saved = await controller.handleMessage({ action: 'hirz:saveItem', title: 'Login', username: 'a', password: 'p' });
  assert.equal(saved.errorKey, 'error.noCloudVault');
  const synced = await controller.handleMessage({ action: 'hirz:syncVault' });
  assert.equal(synced.errorKey, 'error.noCloudVault');
  assert.equal(sessions.getUnlockedHeader()?.vaultId, work.header.vaultId);
  const cache = await store.loadVaultCache();
  assert.deepEqual([records.size, cache.outbox.length, cache.header.vaultId], [1, 1, work.header.vaultId]);

  // A new master password of that vault still locks it.
  fb.getVault = async () => ({ header: { ...work.header, salt: 'AAAAAAAAAAAAAAAAAAAAAA' } });
  await controller.handleMessage({ action: 'hirz:syncVault' });
  assert.equal(sessions.isUnlocked(), false);
});

test('while a page compares a vault with its new cloud vault, the worker only saves here', async t => {
  const { work, sessions, store, fb, profiles, controller } = await twoCloudVaults(t);
  await sessions.unlock(work.master, work.header);
  profiles.find(item => item.id === 'work').again = true;
  const asked = [];
  fb.getVault = async () => { asked.push('vault'); return { header: work.header }; };
  fb.write = async () => { asked.push('write'); };
  assert.equal((await controller.handleMessage({ action: 'hirz:saveItem', title: 'Login', username: 'a', password: 'p' })).ok, true);
  await controller.handleMessage({ action: 'hirz:syncVault' });
  assert.deepEqual([asked, (await store.loadVaultCache()).outbox.length], [[], 1]);
  assert.equal(sessions.getUnlockedHeader()?.vaultId, work.header.vaultId);
});

test('pending edits: sign-out warns first and only clears after exact acknowledgement', async t => {
  const { fb, edit, signOut, resolve, cache, writes } = await syncFixture(t, false);
  await edit('Unsynced');
  const queued = await cache();
  fb.online = true;
  const warning = await signOut();
  assert.equal(warning.ok, false);
  assert.equal(warning.pending.count, 1);
  assert.equal(warning.pending.mode, 'signOut');
  assert.deepEqual(await cache(), queued);
  assert.equal(writes.length, 0);
  const done = await resolve(warning.pending, 'sync');
  assert.equal(done.ok, true);
  assert.deepEqual(fb.remote, queued.outbox[0].envelope);
  assert.equal(await cache(), null);
  assert.equal(fb.user, null);
});

for (const missing of [false, true]) {
  test(`pending edits: ${missing ? 'missing' : 'rotated'} header isolates the queue until confirmed rebuild`, async t => {
    const { fb, edit, sync, cache, send, storage, writes } = await syncFixture(t, true);
    await edit('Local key');
    const queued = await cache();
    const header = missing ? null : { ...queued.header, nonce: 'B'.repeat(32) };
    fb.getVault = async () => ({ header });
    fb.online = true;
    const result = await sync();
    assert.equal(result.ok, false);
    assert.equal(result.pending.mode, 'rebuild');
    assert.deepEqual((await cache()).outbox, queued.outbox);
    assert.deepEqual((await cache()).header, queued.header);
    assert.equal((await send('hirz:listItems')).ok, false);
    const restarted = createBackgroundController({ storage, getFirebase: () => fb });
    const { state } = await restarted.handleMessage({ action: 'hirz:getState' });
    assert.equal(state.hasCachedVault, false);
    assert.equal(state.pending.count, 1);
    assert.equal((await restarted.handleMessage({ action: 'hirz:unlockVault',
      masterPassword: 'extension sync fixture master password' })).ok, false);
    const discard = { action: 'hirz:resolvePending', token: state.pending.token, choice: 'discard' };
    assert.equal((await restarted.handleMessage(discard)).ok, false);
    assert.deepEqual((await cache()).outbox, queued.outbox);
    assert.equal((await restarted.handleMessage({ ...discard, confirmed: true })).ok, true);
    assert.deepEqual((await cache()).header, header);
    assert.equal((await cache()).outbox, undefined);
    assert.equal(writes.length, 0);
  });
}

test('pending edits: offline export authenticates the queued passkey and needs separate saved confirmation', async t => {
  const { fb, edit, cache, signOut, resolve, send } = await syncFixture(t, true);
  await edit('Local passkey');
  const queued = await cache();
  fb.access = async () => { throw Object.assign(new Error(), { code: 'auth/network-request-failed' }); };
  await send('hirz:lockVault');
  const { pending } = await resolve((await signOut()).pending, 'sync');
  assert.equal(pending.mode, 'failed');
  assert.equal(pending.locked, true);
  assert.equal((await resolve(pending, 'saved', { confirmed: true })).ok, false);
  assert.equal((await resolve(pending, 'export', { masterPassword: 'wrong' })).ok, false);
  const masterPassword = 'extension sync fixture master password';
  const { backup } = await resolve(pending, 'export', { masterPassword });
  assert.doesNotMatch(backup, /Local passkey|user@example|biometric|outbox|sealedKey/);
  const restored = VaultSession.importBackup(encoder.encode(masterPassword), backup);
  try {
    const [record] = JSON.parse(backup).records;
    assert.deepEqual(record.envelope, queued.outbox[0].envelope);
    const decoded = JSON.parse(new TextDecoder().decode(restored.openRecord(record.id, JSON.stringify(record.envelope))));
    assert.equal(decoded.title, 'Local passkey');
    assert.ok(decoded.siteKey.sealedKey);
  } finally { lockSession(restored); }
  assert.deepEqual(await cache(), queued);
  assert.equal((await send('hirz:getState')).state.unlocked, false);
  assert.equal((await resolve(pending, 'saved', { confirmed: true })).ok, true);
  assert.equal(await cache(), null);
});

test('pending edits: stale or unconfirmed discard cannot remove a later edit with the same count', async t => {
  const { edit, cache, signOut, resolve, send } = await syncFixture(t, false);
  await edit('First');
  const { pending } = await resolve((await signOut()).pending, 'sync');
  assert.equal((await resolve(pending, 'discard')).ok, false);
  const discard = { choice: 'discard', confirmed: true, token: pending.token };
  assert.equal((await send('hirz:resolvePending', discard, { tab: { id: 1 } })).ok, false);
  await edit('Second');
  const updated = await cache();
  assert.equal((await send('hirz:resolvePending', discard)).ok, false);
  assert.deepEqual(await cache(), updated);
  const retry = await resolve((await signOut()).pending, 'sync');
  assert.equal((await resolve(retry.pending, 'discard', { confirmed: true })).ok, true);
  assert.equal(await cache(), null);
});

test('pending edits: a different cloud account cannot see, sync, export or discard the original queue', async t => {
  const { fb, edit, signOut, resolve, sync, cache, send } = await syncFixture(t, false);
  await edit('Original');
  const queued = await cache();
  const { pending } = await signOut();
  fb.user = { uid: 'other', cloud: 'other:other', email: 'other@example.com' };
  fb.getVault = async () => ({ header: queued.header });
  assert.equal((await sync()).ok, false);
  assert.equal((await send('hirz:getState')).state.pending, undefined);
  assert.equal((await send('hirz:getState')).state.hasCachedVault, false);
  assert.equal((await resolve(pending, 'export')).backup, undefined);
  assert.equal((await resolve(pending, 'discard', { confirmed: true })).ok, false);
  assert.equal((await signOut()).pending, undefined);
  assert.deepEqual((await cache()).outbox, queued.outbox);
});

test('pending edits: a signed-out worker cannot unlock or export a retained queue', async t => {
  const { fb, edit, cache, storage, signOut } = await syncFixture(t, false);
  await edit('Local');
  const { pending } = await signOut();
  const queued = await cache();
  fb.user = null;
  const worker = createBackgroundController({ storage, getFirebase: () => fb });
  const masterPassword = 'extension sync fixture master password';
  const { state } = await worker.handleMessage({ action: 'hirz:getState' });
  assert.equal(state.pending, undefined);
  assert.equal(state.hasCachedVault, false);
  assert.equal((await worker.handleMessage({ action: 'hirz:unlockVault', masterPassword })).ok, false);
  assert.equal((await worker.handleMessage({ action: 'hirz:resolvePending',
    choice: 'export', token: pending.token, masterPassword })).backup, undefined);
  assert.deepEqual(await cache(), queued);
});

test('pending edits: revoked access still locks and purges without offering recovery', async t => {
  const { fb, edit, signOut, resolve, cache } = await syncFixture(t, false);
  await edit('Unsynced');
  const { pending } = await signOut();
  fb.access = async () => ({ approved: false });
  const res = await resolve(pending, 'sync');
  assert.equal(res.pending, undefined);
  assert.equal(res.errorKey, 'access.pending');
  assert.equal(await cache(), null);
  assert.equal(fb.user, null);
});

test('pending edits: revocation during upload cannot fall through to offline recovery', async t => {
  const { fb, edit, signOut, resolve, cache } = await syncFixture(t, false);
  await edit('Local');
  fb.write = async () => { throw Object.assign(new Error(), { code: 'auth/user-token-expired' }); };
  const result = await resolve((await signOut()).pending, 'sync');
  assert.equal(result.errorKey, 'access.required');
  assert.equal(result.pending, undefined);
  assert.equal(await cache(), null);
  assert.equal(fb.user, null);
});

test('pending edits: transaction mismatch allows old-password export and a failed reload keeps the original', async t => {
  const { fb, edit, cache, resolve, send } = await syncFixture(t, false);
  fb.write = async () => { throw new VaultUiError('error.cloudMismatch'); };
  const { pending } = await edit('Local');
  assert.equal(pending.mode, 'rebuild');
  const blocked = await cache();
  const masterPassword = 'extension sync fixture master password';
  const { backup } = await resolve(pending, 'export', { masterPassword });
  assert.deepEqual(JSON.parse(backup).header, blocked.header);
  assert.deepEqual(JSON.parse(backup).records[0].envelope, blocked.outbox[0].envelope);
  assert.equal((await send('hirz:getState')).state.unlocked, false);
  fb.pull = async function* () { throw Object.assign(new Error(), { code: 'unavailable' }); };
  assert.equal((await resolve(pending, 'saved', { confirmed: true })).ok, false);
  assert.deepEqual(await cache(), blocked);
  fb.pull = async function* () { fb.user = { uid: 'other', cloud: 'other:other' }; };
  assert.equal((await resolve(pending, 'discard', { confirmed: true })).ok, false);
  assert.deepEqual(await cache(), blocked);
});

test('pending edits: a partial sign-out sync exports only the remaining local version', async t => {
  const { edit, fb, signOut, resolve, cache, seal } = await syncFixture(t, false);
  const conflicted = await edit('local');
  await edit('accepted', null);
  const other = seal(6, 'remote');
  fb.write = async (uid, header, op) => ({ id: op.id, envelope: op.id === conflicted.id ? other : op.envelope });
  const { pending } = await signOut();
  assert.equal(pending.count, 2);
  const failed = await resolve(pending, 'sync');
  assert.equal(failed.pending.count, 1);
  const { backup } = await resolve(failed.pending, 'export');
  const saved = await cache();
  assert.deepEqual(JSON.parse(backup).records, [{ id: conflicted.id, envelope: saved.outbox[0].envelope }]);
  assert.deepEqual(saved.records.find(row => row.id === conflicted.id).conflict.envelope, other);
  fb.access = async () => { throw Object.assign(new Error(), { code: 'auth/user-disabled' }); };
  assert.equal((await resolve(failed.pending, 'export')).errorKey, 'access.required');
  assert.equal(await cache(), null);
});

test('extension sync: rejected and missing acknowledgements never clear pending edits', async t => {
  const { fb, edit, sync, cache } = await syncFixture(t, false);
  fb.write = async () => { throw new Error('rejected'); };
  assert.equal((await edit('Local')).ok, false);
  const queued = await cache();
  assert.equal(queued.outbox.length, 1);
  for (const reply of [null, { id: 'other', envelope: queued.outbox[0].envelope }]) {
    fb.write = async () => reply;
    assert.equal((await sync()).ok, false);
    assert.deepEqual((await cache()).outbox, queued.outbox);
  }
});

test('extension sync: a later rejection preserves earlier conflicts and acknowledgements', async t => {
  const { fb, edit, sync, cache, seal, checkRecord } = await syncFixture(t, true);
  const conflict = await edit('Local key');
  const accepted = await edit('New login', null);
  const rejected = await edit('Another login', null);
  const other = seal(6, 'Remote key');
  fb.write = async (uid, header, op) => {
    if (op.id === conflict.id) return { id: op.id, envelope: other };
    if (op.id === accepted.id) return { id: op.id, envelope: op.envelope };
    throw Object.assign(new Error('denied'), { code: 'permission-denied' });
  };
  assert.equal((await sync()).ok, false);
  const saved = await cache();
  assert.deepEqual(saved.outbox.map(op => op.id), [conflict.id, rejected.id]);
  const row = saved.records.find(record => record.id === conflict.id);
  checkRecord(row.envelope, 'Local key');
  assert.deepEqual(row.conflict.envelope, other);
  assert.equal(saved.account.lastSyncAt, makeFakeCipherFixture().account.lastSyncAt);
});

test('extension sync: repair older skipped revisions once, even if the acknowledgement is lost', async t => {
  const { fb, cache, sync, writes, checkRecord } = await syncFixture(t, true, { legacy: true });
  fb.online = true;
  const write = fb.write.bind(fb);
  fb.write = async (...args) => {
    await write(...args);
    throw Object.assign(new Error('lost reply'), { code: 'unavailable' });
  };
  assert.equal((await sync()).ok, false);
  assert.deepEqual((await cache()).outbox[0].envelope, fb.remote);
  fb.write = write;
  assert.equal((await sync()).ok, true);
  assert.equal(writes[0].revision, 6);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal((await cache()).outbox, undefined);
  checkRecord(fb.remote, 'Legacy edit');
});

test('privilege separation, frameId:0 fillTab isolation, auto-save/update with history, and offline outbox sync', async () => {
  const wasmBytes = await readFile(new URL('web/wasm/vault_bg.wasm', ROOT));
  await initWasm(wasmBytes);

  const masterPhrase = 'correct horse battery staple phase2 sync';
  const vault = VaultSession.create(encoder.encode(masterPhrase));
  const header = JSON.parse(vault.headerJson());
  const githubId = newRecordId();
  const githubEnv = JSON.parse(vault.sealRecord(githubId, 1, encoder.encode(JSON.stringify({
    type: 'password',
    title: 'GitHub',
    username: 'octocat@example.com',
    password: 'old-gh-password',
    url: 'https://github.com/login',
    websites: [],
    totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    passwordHistory: [],
    modifiedAt: 1000,
  }))));
  const otherId = newRecordId();
  const otherEnv = JSON.parse(vault.sealRecord(otherId, 1, encoder.encode(JSON.stringify({
    type: 'password',
    title: 'Bank',
    username: 'alice@bank.example',
    password: 'bank-password',
    url: 'https://bank.example/login',
    websites: [],
    modifiedAt: 1000,
  }))));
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
    account: { uid: 'uid-p2', email: 'octocat@example.com', cloud: 'hirz-bd58e:uid-p2', lastSyncAt: 1000 },
    header,
    nameEnvelope: null,
    cursor: { seconds: 1, nanoseconds: 0 },
    records: [
      { id: githubId, envelope: githubEnv, updatedAt: { seconds: 1, nanoseconds: 0 } },
      { id: otherId, envelope: otherEnv, updatedAt: { seconds: 1, nanoseconds: 0 } },
    ],
  });

  let online = true;
  const pushedWrites = [];
  const sentTabMessages = [];
  const copies = [];
  const alarms = { async create() {}, async clear() {} };

  const controller = createBackgroundController({
    storage,
    alarms,
    copyCode: async code => Boolean(copies.push(code)),
    sessionManager: createSessionManager({ alarms }),
    getFirebase: () => ({
      identity: u => `hirz-bd58e:${u.uid}`,
      waitForAuthReady: async () => ({ uid: 'uid-p2', email: 'octocat@example.com', emailVerified: true }),
      access: async () => ({ approved: true, admin: false }),
      getVault: async () => ({ header, nameEnvelope: null }),
      async *pull() {},
      write: async (_uid, _header, op) => {
        if (!online) {
          const err = new Error('offline');
          err.code = 'unavailable';
          throw err;
        }
        pushedWrites.push(op);
        return { id: op.id, envelope: op.envelope, updatedAt: { seconds: 2, nanoseconds: 0 } };
      },
      signOut: async () => {},
    }),
    tabs: {
      async get(tabId) {
        return { id: tabId, url: tabId === 7 ? 'https://github.com/login' : 'https://evil.com/phish' };
      },
      async sendMessage(tabId, msg, opts) {
        sentTabMessages.push({ tabId, msg, opts });
        return { ok: true };
      },
    },
    now: () => 59_000,
  });

  const contentSender = { id: 'ext', tab: { id: 7 }, url: 'https://github.com/login' };
  const phishSender = { id: 'ext', tab: { id: 9 }, url: 'https://github.com.evil.com/login' };

  const inline = await controller.handleMessage({ action: 'hirz:generatePassword' }, contentSender);
  assert.equal(inline.password.length, 20);
  for (const pattern of [/[A-Z]/, /[a-z]/, /[0-9]/, /[^a-zA-Z0-9]/]) {
    assert.ok(pattern.test(inline.password));
  }
  assert.notEqual((await controller.handleMessage({ action: 'hirz:generatePassword' }, contentSender)).password, inline.password);

  for (const kind of ['login', 'username', 'password', 'totp', 'copy', 'autoCopy']) {
    const result = await controller.handleMessage({ action: 'hirz:getFillCredentials', id: githubId, kind }, contentSender);
    assert.deepEqual(result, { ok: false, errorKey: 'error.locked' });
  }
  for (const kind of ['login', 'totp', 'generated']) {
    const result = await controller.handleMessage({ action: 'hirz:fillTab', tabId: 7, id: githubId, kind, value: inline.password });
    assert.deepEqual(result, { ok: false, errorKey: 'error.locked' });
  }
  assert.deepEqual(copies, []);
  assert.deepEqual(sentTabMessages, []);

  // When locked, reportCapturedCredentials must immediately discard plaintext
  const lockedCapture = await controller.handleMessage(
    { action: 'hirz:reportCapturedCredentials', username: 'u', password: 'secret' },
    contentSender,
  );
  assert.deepEqual(lockedCapture, { ok: true, mode: 'locked' });
  assert.equal(controller.getPendingSaveCount(), 0);

  // Unlock from popup context (no sender.tab)
  await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword: masterPhrase });

  // Content script cannot invoke privileged actions
  for (const privileged of ['hirz:listItems', 'hirz:getItemField', 'hirz:getItemHealth', 'hirz:saveItem', 'hirz:moveItem', 'hirz:createFolder', 'hirz:fillTab', 'hirz:lockVault', 'hirz:consumePendingFill', 'hirz:completeBiometricBridge']) {
    const blocked = await controller.handleMessage({ action: privileged, id: githubId, field: 'password' }, contentSender);
    assert.deepEqual(blocked, { ok: false, errorKey: 'error.unsupportedAction' });
  }

  // Inline master password unlock from content script works cleanly
  await controller.handleMessage({ action: 'hirz:lockVault' });
  const badInlineUnlock = await controller.handleMessage({ action: 'hirz:unlockInline', masterPassword: 'wrong' }, contentSender);
  assert.equal(badInlineUnlock.ok, false);
  const okInlineUnlock = await controller.handleMessage({ action: 'hirz:unlockInline', masterPassword: masterPhrase }, contentSender);
  assert.deepEqual(okInlineUnlock, { ok: true });

  // Requesting unlock & fill stores pending fill for tabId and consumes once unlocked
  const reqUnlock = await controller.handleMessage({ action: 'hirz:requestUnlockAndFill' }, contentSender);
  assert.equal(reqUnlock.ok, true);
  const consumed = await controller.handleMessage({ action: 'hirz:consumePendingFill', tabId: 7 });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.hasPending, true);
  assert.equal(consumed.origin, 'https://github.com');
  controller.setPendingFillForTab(7, 'https://gist.github.com');
  assert.equal((await controller.handleMessage({ action: 'hirz:consumePendingFill', tabId: 7 })).hasPending, false);
  const consumedAgain = await controller.handleMessage({ action: 'hirz:consumePendingFill', tabId: 7 });
  assert.deepEqual(consumedAgain, { ok: true, hasPending: false });

  // Matches use sender.url (ignoring any spoofed url in payload) and never include passwords
  const matchesRes = await controller.handleMessage({ action: 'hirz:getMatchesForTab', url: 'https://bank.example' }, contentSender);
  assert.equal(matchesRes.ok, true);
  assert.equal(matchesRes.matches.length, 1);
  assert.equal(matchesRes.matches[0].id, githubId);
  assert.equal('password' in matchesRes.matches[0], false);

  // Phishing domain receives zero matches and cannot fetch credentials
  const phishMatches = await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, phishSender);
  assert.deepEqual(phishMatches.matches, []);
  const phishFill = await controller.handleMessage({ action: 'hirz:getFillCredentials', id: githubId }, phishSender);
  assert.equal(phishFill.ok, false);
  assert.equal(phishFill.errorKey, 'autofill.tabMismatch');

  for (const sender of [
    { ...contentSender, url: 'https://github.com:8080' },
    { ...contentSender, url: 'https://gist.github.com' },
    { ...contentSender, origin: 'null' },
    { ...contentSender, origin: 'https://other.test' },
  ]) {
    assert.deepEqual((await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, sender)).matches, []);
    assert.equal((await controller.handleMessage({ action: 'hirz:getFillCredentials', id: githubId }, sender)).ok, false);
  }

  // Legitimate sender gets credentials + TOTP
  const okFill = await controller.handleMessage(
    { action: 'hirz:getFillCredentials', id: githubId, includeTotp: true },
    contentSender,
  );
  assert.equal(okFill.ok, true);
  assert.equal(okFill.username, 'octocat@example.com');
  assert.equal(okFill.password, 'old-gh-password');
  assert.equal(okFill.totpCode, '287082');
  const request = kind => ({ action: 'hirz:getFillCredentials', id: githubId, kind });
  assert.deepEqual(await controller.handleMessage(request('totp'), contentSender), { ok: true, totpCode: '287082' });
  assert.equal((await controller.handleMessage(request('copy'), phishSender)).ok, false);
  assert.equal((await controller.handleMessage(request('autoCopy'), contentSender)).copied, true);
  assert.deepEqual(copies, ['287082']);
  const settings = { action: 'hirz:setPreferences', language: 'en', theme: 'system', passkeysEnabled: true };
  assert.equal((await controller.handleMessage({ ...settings, autoCopyTotp: false })).state.autoCopyTotp, false);
  assert.equal((await controller.handleMessage(request('autoCopy'), contentSender)).skipped, true);
  assert.deepEqual(copies, ['287082']);
  assert.equal((await controller.handleMessage(request('copy'), contentSender)).copied, true);
  assert.deepEqual(copies, ['287082', '287082']);
  await controller.handleMessage({ ...settings, autoCopyTotp: true });

  // hirz:fillTab sends ONLY to top-level frameId: 0 and rejects mismatched tab URL
  const badTabFill = await controller.handleMessage({ action: 'hirz:fillTab', tabId: 99, id: githubId, kind: 'login' });
  assert.equal(badTabFill.ok, false);
  assert.equal(badTabFill.errorKey, 'autofill.tabMismatch');

  for (const kind of ['login', 'generated', 'totp']) {
    const stale = await controller.handleMessage({
      action: 'hirz:fillTab', tabId: 7, origin: 'https://github.com:8443', id: githubId, kind, value: 'fixture',
    });
    assert.equal(stale.errorKey, 'autofill.tabMismatch');
  }
  const okTabFill = await controller.handleMessage({ action: 'hirz:fillTab', tabId: 7, origin: 'https://github.com', id: githubId, kind: 'login' });
  assert.equal(okTabFill.ok, true);
  assert.equal(sentTabMessages.length, 1);
  assert.deepEqual(sentTabMessages[0].opts, { frameId: 0 });
  assert.equal(sentTabMessages[0].msg.password, 'old-gh-password');
  assert.equal(sentTabMessages[0].msg.autoCopyId, githubId);
  assert.equal(sentTabMessages[0].msg.origin, 'https://github.com');

  // Submitting unchanged credentials does not prompt
  const unchangedCap = await controller.handleMessage(
    { action: 'hirz:reportCapturedCredentials', username: 'octocat@example.com', password: 'old-gh-password' },
    contentSender,
  );
  assert.deepEqual(unchangedCap, { ok: true, mode: 'none' });

  const signup = await controller.handleMessage(
    { action: 'hirz:reportCapturedCredentials', username: 'signup@example.test', password: inline.password },
    contentSender,
  );
  assert.equal(signup.mode, 'save');
  const sibling = { ...contentSender, url: 'https://gist.github.com' };
  assert.equal((await controller.handleMessage({ action: 'hirz:getPendingSave' }, sibling)).pending, null);
  assert.equal((await controller.handleMessage({ action: 'hirz:confirmPendingSave' }, sibling)).ok, false);
  await controller.handleMessage({ action: 'hirz:dismissPendingSave' }, sibling);
  assert.equal(controller.getPendingSaveCount(), 1);
  await controller.handleMessage({ action: 'hirz:dismissPendingSave' }, contentSender);

  // Submitting changed password triggers update prompt; tampered candidateId is rejected
  const updateCap = await controller.handleMessage(
    { action: 'hirz:reportCapturedCredentials', username: 'octocat@example.com', password: inline.password },
    contentSender,
  );
  assert.equal(updateCap.ok, true);
  assert.equal(updateCap.mode, 'update');
  assert.equal(updateCap.candidateId, githubId);

  const tamperedConfirm = await controller.handleMessage(
    { action: 'hirz:confirmPendingSave', candidateId: otherId },
    contentSender,
  );
  assert.deepEqual(tamperedConfirm, { ok: false, errorKey: 'error.unsupportedAction' });
  assert.equal(controller.getPendingSaveCount(), 0);

  // Re-report and confirm update legitimately -> seals revision 2, appends passwordHistory, pushes to Firestore
  await controller.handleMessage(
    { action: 'hirz:reportCapturedCredentials', username: 'octocat@example.com', password: 'new-gh-password' },
    contentSender,
  );
  const confirmUpdate = await controller.handleMessage(
    { action: 'hirz:confirmPendingSave', candidateId: githubId },
    contentSender,
  );
  assert.equal(confirmUpdate.ok, true);
  assert.equal(confirmUpdate.synced, true);
  assert.equal(pushedWrites.at(-1).revision, 2);

  const editRes = await controller.handleMessage({ action: 'hirz:getItemForEdit', id: githubId });
  assert.equal(editRes.item.password, 'new-gh-password');

  // Offline save via popup queues encrypted outbox entry and flushes on syncVault
  online = false;
  const invalidWebsite = await controller.handleMessage({
    action: 'hirz:saveItem', title: 'Malformed', password: 'fixture', url: 'https:///offline.test',
  });
  assert.equal(invalidWebsite.errorKey, 'editor.invalidWebsite');
  const offlineSave = await controller.handleMessage({
    action: 'hirz:saveItem',
    title: 'Offline Entry',
    username: 'me@offline.test',
    password: 'offline-password-123',
    url: 'offline.test:8443',
    websites: ['localhost:3000'],
    totp: '',
    notes: 'saved offline',
    favorite: false,
  });
  assert.equal(offlineSave.ok, true);
  assert.equal(offlineSave.synced, false);
  assert.equal(offlineSave.item.url, 'https://offline.test:8443/');
  assert.deepEqual(offlineSave.item.websites, ['https://localhost:3000/']);

  const cachedOffline = await storage.loadVaultCache();
  assert.equal(cachedOffline.outbox?.length, 1);
  assert.doesNotMatch(JSON.stringify(cachedOffline), /offline-password-123/);

  online = true;
  const syncRes = await controller.handleMessage({ action: 'hirz:syncVault' });
  assert.equal(syncRes.ok, true);
  const cachedAfterSync = await storage.loadVaultCache();
  assert.equal(cachedAfterSync.outbox, undefined);
  assert.ok(pushedWrites.some(op => op.id === offlineSave.id));

  // Popup folders, move, notes copy and password health stay encrypted and validated
  const noteField = await controller.handleMessage({ action: 'hirz:getItemField', id: offlineSave.id, field: 'notes' });
  assert.deepEqual(noteField, { ok: true, value: 'saved offline' });
  assert.equal((await controller.handleMessage({ action: 'hirz:createFolder', title: '  ' })).errorKey, 'error.inputLength');
  const folderRes = await controller.handleMessage({ action: 'hirz:createFolder', title: 'Work' });
  assert.equal(folderRes.ok, true);
  assert.doesNotMatch(JSON.stringify(await storage.loadVaultCache()), /"Work"/);
  const badMove = await controller.handleMessage({ action: 'hirz:moveItem', id: offlineSave.id, folderId: offlineSave.id });
  assert.equal(badMove.errorKey, 'error.missingLocal');
  const moveRes = await controller.handleMessage({ action: 'hirz:moveItem', id: offlineSave.id, folderId: folderRes.id });
  assert.equal(moveRes.ok, true);
  assert.equal(moveRes.item.folderId, folderRes.id);
  const listed = await controller.handleMessage({ action: 'hirz:listItems' });
  assert.deepEqual(listed.folders, [{ id: folderRes.id, title: 'Work' }]);
  assert.ok(Array.isArray(listed.trash));
  const moved = listed.items.find(item => item.id === offlineSave.id);
  assert.equal(moved.folderId, folderRes.id);
  assert.equal(moved.hasNotes, true);
  assert.equal('notes' in moved, false);
  assert.equal(listed.items.some(item => item.id === folderRes.id), false);
  const healthRes = await controller.handleMessage({ action: 'hirz:getItemHealth', id: offlineSave.id });
  assert.equal(healthRes.ok, true);
  assert.deepEqual(Object.keys(healthRes.health).sort(), ['old', 'reused', 'unknownAge', 'weak']);
  assert.equal(healthRes.health.weak, false);
  assert.doesNotMatch(JSON.stringify(healthRes), /offline-password-123/);
  // The same check as the app: twelve characters are not enough when they are easy to guess.
  const guessable = await controller.handleMessage({
    action: 'hirz:saveItem', title: 'Guessable', username: '', password: 'iloveyou2024',
    url: '', websites: [], totp: '', notes: '', favorite: false,
  });
  assert.equal(guessable.ok, true);
  assert.equal((await controller.handleMessage({ action: 'hirz:getItemHealth', id: guessable.id })).health.weak, true);
  for (const action of ['hirz:moveItem', 'hirz:createFolder', 'hirz:getItemHealth']) {
    assert.equal((await controller.handleMessage({ action, id: offlineSave.id, title: 'x' }, sender)).ok, false);
  }
});

test('offscreen clearSystemClipboard writes empty string or uses execCommand fallback', async () => {
  let written = 'secret';
  const okNative = await clearSystemClipboard({
    nav: {
      clipboard: {
        async writeText(val) {
          written = val;
        },
      },
    },
    doc: null,
  });
  assert.equal(okNative, true);
  assert.equal(written, '');
  assert.equal(await writeSystemClipboard({
    code: '012345', nav: { clipboard: { writeText: async value => { written = value; } } },
  }), true);
  assert.equal(written, '012345');

  let copiedViaExec = false;
  let removed = false;
  const fakeArea = {
    value: '',
    style: {},
    setAttribute() {},
    focus() {},
    select() {},
    remove() {
      removed = true;
    },
  };
  const okFallback = await clearSystemClipboard({
    nav: {
      clipboard: {
        async writeText() {
          throw new Error('Document is not focused');
        },
      },
    },
    doc: {
      body: { appendChild() {} },
      createElement: () => fakeArea,
      execCommand: cmd => {
        copiedViaExec = cmd === 'copy';
        return true;
      },
    },
  });
  assert.equal(okFallback, true);
  assert.equal(copiedViaExec, true);
  assert.equal(removed, true);
  assert.equal(fakeArea.value, '');
});

test('detector.js detects standalone 2-step User ID / Email inputs and traverses open Shadow DOM', () => {
  const originalInput = globalThis.HTMLInputElement;
  const originalStyle = globalThis.getComputedStyle;
  class MockInput {
    constructor(attrs = {}) {
      this.type = attrs.type || 'text';
      this.name = attrs.name || '';
      this.id = attrs.id || '';
      this.placeholder = attrs.placeholder || '';
      this.disabled = Boolean(attrs.disabled);
      this.readOnly = Boolean(attrs.readOnly);
      this.maxLength = attrs.maxLength ?? -1;
      this.inputMode = attrs.inputMode || '';
      this.labels = attrs.labels || [];
      this.form = attrs.form || null;
      this._attrs = attrs;
    }
    getAttribute(key) {
      return this._attrs[key] ?? null;
    }
    getBoundingClientRect() {
      return { width: 220, height: 38 };
    }
  }
  globalThis.HTMLInputElement = MockInput;
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });

  try {
    const adpUserId = new MockInput({ type: 'text', id: 'login-form_user_id', placeholder: 'User ID' });
    const amazonEmail = new MockInput({ type: 'email', id: 'ap_email', name: 'email' });
    const searchBox = new MockInput({ type: 'search', name: 'q', placeholder: 'Search' });
    const shadowUser = new MockInput({ type: 'text', name: 'userid', autocomplete: 'username' });

    const fakeShadowRoot = {
      querySelectorAll: sel => (sel === 'input' ? [shadowUser] : []),
    };
    const fakeHost = {
      hasAttribute: () => false,
      shadowRoot: fakeShadowRoot,
    };
    const fakeDoc = {
      querySelectorAll: sel => (sel === 'input' ? [adpUserId, amazonEmail, searchBox] : [fakeHost]),
    };

    const detected = scanLoginInputs(fakeDoc);
    assert.deepEqual(
      detected.map(d => [d.input, d.kind]),
      [
        [adpUserId, 'username'],
        [amazonEmail, 'username'],
        [shadowUser, 'username'],
      ],
    );
  } finally {
    globalThis.HTMLInputElement = originalInput;
    globalThis.getComputedStyle = originalStyle;
  }
});

test('dist-extension bundle contains all MV3 Phase 2 artifacts without external scripts, ESM in content.js, or eval', async () => {
  const requiredFiles = [
    'dist-extension/passkey-main.js',
    'dist-extension/passkey-bridge.js',
    'dist-extension/passkey.js',
    'dist-extension/passkey.html',
    'dist-extension/passkey.css',
    'dist-extension/manifest.json',
    'dist-extension/background.js',
    'dist-extension/assets/app/app.js',
    'dist-extension/assets/app/auth.js',
    'dist-extension/assets/app/worker.js',
    'dist-extension/auth.html',
    'dist-extension/vault.html',
    'dist-extension/offscreen.js',
    'dist-extension/offscreen.html',
    'dist-extension/unlock-bridge.js',
    'dist-extension/unlock-bridge.html',
    'dist-extension/content.js',
    'dist-extension/popup.html',
    'dist-extension/assets/app/style.css',
    'dist-extension/assets/app/extension.css',
    'dist-extension/vault_bg.wasm',
    'dist-extension/icons/icon-16.png',
    'dist-extension/icons/icon-32.png',
    'dist-extension/icons/icon-48.png',
    'dist-extension/icons/icon-128.png',
    'dist-extension/icons/logo.svg',
  ];

  for (const rel of requiredFiles) {
    await access(new URL(rel, ROOT));
  }

  for (const rel of requiredFiles.filter(name => name.endsWith('.html'))) {
    const policy = /<head>\n  <meta http-equiv="Content-Security-Policy" content="(connect-src 'self' [^"]*)">/
      .exec(await readFile(new URL(rel, ROOT), 'utf8'))?.[1];
    assert.ok(policy, `${rel} has no policy of its own`);
    assert.doesNotMatch(policy, /\*|webauthn/, `${rel} may read the lists of related websites`);
  }

  for (const bundleRel of ['dist-extension/background.js', 'dist-extension/assets/app/app.js', 'dist-extension/assets/app/auth.js', 'dist-extension/offscreen.js', 'dist-extension/unlock-bridge.js', 'dist-extension/content.js']) {
    const bundle = await readFile(new URL(bundleRel, ROOT), 'utf8');
    assert.doesNotMatch(bundle, /apis\.google\.com/, `${bundleRel} references apis.google.com`);
    assert.doesNotMatch(bundle, /\bXMLHttpRequest\b/, `${bundleRel} uses XMLHttpRequest`);
    assert.doesNotMatch(bundle, /\beval\s*\(|\bnew\s+Function\b/, `${bundleRel} uses dynamic code eval`);
  }

  const contentBundle = await readFile(new URL('dist-extension/content.js', ROOT), 'utf8');
  assert.doesNotMatch(contentBundle, /\bfetch\s*\(/, 'content.js must not call fetch()');
  assert.doesNotMatch(contentBundle, /^\s*(import|export)\s/m, 'content.js must be an IIFE without ESM imports/exports');

  const extConfig = JSON.parse(await readFile(new URL('extension/firebase.production.json', ROOT), 'utf8'));
  const webConfig = JSON.parse(await readFile(new URL('web/firebase.production.json', ROOT), 'utf8'));
  assert.notEqual(extConfig.apiKey, webConfig.apiKey, 'extension must use its dedicated restricted API key');
  const bgBundle = await readFile(new URL('dist-extension/background.js', ROOT), 'utf8');
  assert.ok(bgBundle.includes(extConfig.apiKey), 'dist-extension/background.js must embed extension API key');
  assert.equal(bgBundle.includes(webConfig.apiKey), false, 'dist-extension/background.js must not embed main web API key');
});

test('every text the extension asks for exists in English and Arabic', async () => {
  const keys = new Set(['menu.login', 'menu.username', 'menu.password', 'menu.copy', 'menu.generate']);
  for (const file of ['content/overlay.js', 'content/save-banner.js', 'content/passkey-prompt.js', 'content/index.js', 'bridge/index.js']) {
    const source = await readFile(new URL('extension/src/' + file, ROOT), 'utf8');
    for (const [, key] of source.matchAll(/'((?:content|site|unlock|bridge|passkey|generator|action)\.\w+)'/g)) keys.add(key);
  }
  assert.ok(keys.size > 20);
  for (const key of keys) {
    assert.notEqual(translate('en', key), key, key);
    assert.match(translate('ar', key), /[ا-ي]/, key);
    assert.notEqual(translate('ar', key), translate('en', key), key);
  }
});

test('createBackgroundController initializes with default parameters in MV3 Service Worker context', async () => {
  const originalChrome = globalThis.chrome;
  const { BroadcastChannel: originalChannel, indexedDB: originalDatabase } = globalThis;
  const previousStorage = new Map();
  let registeredMessageListener = null;
  // Node has no database of a browser. This one is empty.
  class EmptyRequest { constructor(result) { this.result = result; } }
  const answer = result => {
    const request = new EmptyRequest(result);
    setTimeout(() => request.onsuccess?.());
    return request;
  };
  const database = { transaction() {
    const transaction = { objectStore: () => ({ getAll: () => answer([]), get: () => answer(undefined) }) };
    setTimeout(() => transaction.oncomplete?.(), 20);
    return transaction;
  } };
  globalThis.IDBRequest = EmptyRequest;
  globalThis.IDBKeyRange = { bound: () => undefined };
  globalThis.indexedDB = { open: () => answer(database) };
  globalThis.BroadcastChannel = undefined;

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
    tabs: {
      onRemoved: { addListener() {} },
    },
    commands: {
      onCommand: { addListener() {} },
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
    assert.equal(rpcResult.ok, true, rpcResult.errorKey);
    assert.equal(rpcResult.state.signedIn, false);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.BroadcastChannel = originalChannel;
    globalThis.indexedDB = originalDatabase;
    delete globalThis.IDBRequest;
    delete globalThis.IDBKeyRange;
  }
});

test('the built extension contains the public Google client ID and no client secret', async () => {
  const { clientId } = JSON.parse(await readFile(new URL('extension/google-oauth.json', ROOT), 'utf8'));
  const background = await readFile(new URL('dist-extension/background.js', ROOT), 'utf8');
  assert.deepEqual(
    [...new Set(background.match(/[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com/gi))],
    [clientId],
    'dist-extension/background.js must embed the client ID from extension/google-oauth.json',
  );

  const files = await readdir(new URL('dist-extension/', ROOT), { recursive: true });
  for (const file of files.filter(name => /\.(js|json|html|css|txt)$/.test(name))) {
    const text = await readFile(new URL(`dist-extension/${file.replaceAll('\\', '/')}`, ROOT), 'utf8');
    assert.doesNotMatch(text, /GOCSPX-|client_secret["']?\s*[:=]\s*["'][^"']/i, `${file} contains a Google client secret`);
  }

  // Google only accepts the address of the known extension ID. A "key" here would change that ID.
  const manifest = JSON.parse(await readFile(new URL('dist-extension/manifest.json', ROOT), 'utf8'));
  assert.equal('key' in manifest, false, 'manifest.json must not change the extension ID');
});

test('the extension build stops when the Google client ID is missing or wrong', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hirz-google-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'google-oauth.json');
  const clientId = '123-fixture.apps.googleusercontent.com';

  await assert.rejects(readGoogleClientId({ env: {}, file }), /client ID is missing/);
  for (const config of ['{}', '{"clientId":""}', '{"clientId":null}', '{"clientId":"fixture"}', 'null']) {
    await writeFile(file, config);
    await assert.rejects(readGoogleClientId({ env: {}, file }), /client ID is missing or not valid/, config);
  }
  await writeFile(file, JSON.stringify({ clientId, clientSecret: 'fixture' }));
  await assert.rejects(readGoogleClientId({ env: {}, file }), /only the public "clientId"/);

  await writeFile(file, JSON.stringify({ clientId }));
  assert.equal(await readGoogleClientId({ env: {}, file }), clientId);
  assert.equal(await readGoogleClientId({ env: { GOOGLE_OAUTH_CLIENT_ID: ' ' }, file }), clientId);
  const other = '456-fixture.apps.googleusercontent.com';
  assert.equal(await readGoogleClientId({ env: { GOOGLE_OAUTH_CLIENT_ID: other }, file }), other);

  // The real build must fail too, and leave the extension that is already built as it was.
  const built = new URL('dist-extension/background.js', ROOT);
  const before = await readFile(built, 'utf8');
  await assert.rejects(
    promisify(execFile)(process.execPath, [fileURLToPath(new URL('scripts/build-extension.mjs', ROOT))], {
      env: { ...process.env, GOOGLE_OAUTH_CLIENT_ID: 'fixture' },
    }),
    error => error.code !== 0 && /must be a valid Google OAuth client ID/.test(error.stderr),
  );
  assert.equal(await readFile(built, 'utf8'), before);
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

test('a sign-in held back for the second step completes only with a valid code', async () => {
  const fixture = makeFakeCipherFixture();
  const storageBackend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(storageBackend),
    saveVaultCache: cache => saveVaultCache(cache, storageBackend),
    clearVaultCache: () => clearVaultCache(storageBackend),
    loadPrefs: () => loadPrefs(storageBackend),
    savePrefs: prefs => savePrefs(prefs, storageBackend),
  };
  const fail = code => Object.assign(new Error(code), { code });
  let currentUser = null;
  let expired = false;
  let tried = 0;
  const hold = async () => { throw fail('auth/multi-factor-auth-required'); };
  const controller = createBackgroundController({
    storage,
    launchGoogleAuth: async () => 'token',
    getFirebase: () => ({
      identity: user => `hirz-bd58e:${user.uid}`,
      currentUser: () => currentUser,
      waitForAuthReady: async () => currentUser,
      signInWithPassword: hold,
      signInWithGoogleToken: hold,
      secondStep: error => error.code !== 'auth/multi-factor-auth-required' ? undefined : async code => {
        tried++;
        if (expired) throw fail('auth/invalid-multi-factor-session');
        if (code !== '123456') throw fail('auth/invalid-verification-code');
        currentUser = { uid: 'two-step', email: 'user@example.com', emailVerified: true };
        return { user: currentUser };
      },
      access: async () => ({ approved: true, admin: false }),
      getVault: async () => ({ header: fixture.header, nameEnvelope: fixture.nameEnvelope }),
      async *pull() { yield fixture.records; },
      signOut: async () => { currentUser = null; },
      verifyEmail: async () => {},
    }),
  });
  const send = (action, payload) => controller.handleMessage({ action, ...payload });
  const credentials = { email: 'user@example.com', password: 'password' };
  const waiting = async () => (await send('hirz:getState')).state.needsCode;

  assert.deepEqual(await send('hirz:signInCode', { code: '123456' }), { ok: false, errorKey: 'mfa.expired', needsCode: false });
  assert.deepEqual(await send('hirz:signIn', credentials), { ok: false, needsCode: true });
  assert.equal(await waiting(), true);
  assert.equal((await send('hirz:getState')).state.signedIn, false);
  assert.deepEqual(await send('hirz:signInCode', { code: '12ab' }), { ok: false, errorKey: 'mfa.wrongCode', needsCode: true });
  assert.equal(tried, 0);
  assert.deepEqual(await send('hirz:signInCode', { code: '000000' }), { ok: false, errorKey: 'mfa.wrongCode', needsCode: true });
  await send('hirz:cancelSignIn');
  assert.equal(await waiting(), false);

  await send('hirz:signInWithGoogle');
  expired = true;
  assert.deepEqual(await send('hirz:signInCode', { code: '123456' }), { ok: false, errorKey: 'mfa.expired', needsCode: false });
  assert.equal(await waiting(), false);
  expired = false;

  await send('hirz:signInWithGoogle');
  const done = await send('hirz:signInCode', { code: '123456' });
  assert.equal(done.ok, true);
  assert.equal(done.state.signedIn, true);
  assert.equal(done.state.needsCode, false);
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

  const unlockRes = await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword });
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.state.biometricEnabled, false);
  assert.equal(unlockRes.state.recordCount, 1);

  const badVerify = await controller.handleMessage({ action: 'hirz:verifyMasterPassword', masterPassword: 'wrong-master-password' });
  assert.equal(badVerify.ok, false);
  const okVerify = await controller.handleMessage({ action: 'hirz:verifyMasterPassword', masterPassword });
  assert.equal(okVerify.ok, true);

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

  const dumpedStorage = JSON.stringify(await storageBackend.get('hirz:vaultCache'));
  assert.doesNotMatch(dumpedStorage, new RegExp(prfSecretB64));
  assert.doesNotMatch(dumpedStorage, /correct horse battery staple/);
  assert.doesNotMatch(dumpedStorage, /super-secret-bio-password/);

  const lockRes = await controller.handleMessage({ action: 'hirz:lockVault' });
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.state.unlocked, false);
  assert.equal(lockRes.state.recordCount, null);
  assert.equal(lockRes.state.biometricEnabled, true);

  const paramsRes = await controller.handleMessage({ action: 'hirz:getBiometricParams' });
  assert.equal(paramsRes.ok, true);
  assert.equal(paramsRes.credentialId, credentialIdB64);
  assert.equal(paramsRes.salt, saltB64);

  const wrongBioRes = await controller.handleMessage({
    action: 'hirz:unlockWithBiometric',
    prfSecret: toB64Url(new Uint8Array(32).fill(99)),
  });
  assert.equal(wrongBioRes.ok, false);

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

  const disableRes = await controller.handleMessage({ action: 'hirz:disableBiometric' });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.state.biometricEnabled, false);

  await controller.handleMessage({ action: 'hirz:lockVault' });
  const afterDisableRes = await controller.handleMessage({
    action: 'hirz:unlockWithBiometric',
    prfSecret: prfSecretB64,
  });
  assert.equal(afterDisableRes.ok, false);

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

test('Native Messaging biometric enrollment and inline unlock work with real WASM and clean up on disable', async () => {
  const wasmBytes = await readFile(new URL('web/wasm/vault_bg.wasm', ROOT));
  await initWasm(wasmBytes);

  const masterPassword = 'correct horse battery staple native messaging test';
  const session = VaultSession.create(encoder.encode(masterPassword));
  const header = JSON.parse(session.headerJson());
  session.lock();
  session.free();

  const backend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(backend),
    saveVaultCache: cache => saveVaultCache(cache, backend),
    clearVaultCache: () => clearVaultCache(backend),
    saveBiometricEnrollment: bio => saveBiometricEnrollment(bio, backend),
    clearBiometricEnrollment: () => clearBiometricEnrollment(backend),
    loadPrefs: () => loadPrefs(backend),
    savePrefs: prefs => savePrefs(prefs, backend),
  };
  await saveVaultCache({
    account: { uid: 'uid-nm', email: 'nm@example.com', cloud: 'hirz-bd58e:uid-nm', lastSyncAt: Date.now() },
    header,
    nameEnvelope: null,
    cursor: null,
    records: [],
  }, storageBackendForTest(backend));

  const nativeStore = new Map();
  const alarms = { async create() {}, async clear() {} };
  const controller = createBackgroundController({
    storage,
    alarms,
    sessionManager: createSessionManager({ alarms }),
    sendNative: async payload => {
      if (payload.action === 'ping') return { ok: true, available: true };
      if (payload.action === 'enroll') {
        nativeStore.set(payload.vaultId, payload.secret);
        return { ok: true };
      }
      if (payload.action === 'unlock') {
        const secret = nativeStore.get(payload.vaultId);
        return secret ? { ok: true, secret } : { ok: false, errorKey: 'passkey.failed' };
      }
      if (payload.action === 'remove') {
        nativeStore.delete(payload.vaultId);
        return { ok: true };
      }
      return { ok: false };
    },
  });

  const probe = await controller.handleMessage({ action: 'hirz:probeNativeBiometric' });
  assert.deepEqual(probe, { ok: true, available: true });

  await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword });

  // Content script cannot call hirz:enrollNativeBiometric
  const blocked = await controller.handleMessage(
    { action: 'hirz:enrollNativeBiometric', masterPassword },
    { id: 'ext', tab: { id: 1 }, url: 'https://github.com' },
  );
  assert.deepEqual(blocked, { ok: false, errorKey: 'error.unsupportedAction' });

  const enrollRes = await controller.handleMessage({ action: 'hirz:enrollNativeBiometric', masterPassword });
  assert.equal(enrollRes.ok, true);
  assert.equal(enrollRes.state.biometricEnabled, true);
  assert.equal(nativeStore.has(header.vaultId), true);

  await controller.handleMessage({ action: 'hirz:lockVault' });
  const unlockRes = await controller.handleMessage(
    { action: 'hirz:unlockBiometricInline' },
    { id: 'ext', tab: { id: 1 }, url: 'https://github.com' },
  );
  assert.deepEqual(unlockRes, { ok: true });
  assert.equal(controller.isUnlocked(), true);

  await controller.handleMessage({ action: 'hirz:disableBiometric' });
  assert.equal(nativeStore.has(header.vaultId), false);
});

function storageBackendForTest(backend) {
  return backend;
}

test('Native Messaging biometric readiness caching, concurrent unlock deduplication, and zero popup fallback', async () => {
  const wasmBytes = await readFile(new URL('web/wasm/vault_bg.wasm', ROOT));
  await initWasm(wasmBytes);

  const masterPassword = 'correct horse battery staple single click test';
  const session = VaultSession.create(encoder.encode(masterPassword));
  const header = JSON.parse(session.headerJson());
  const recordId = newRecordId();
  const envelope = JSON.parse(session.sealRecord(recordId, 1, encoder.encode(JSON.stringify({
    type: 'password',
    title: 'Example Account',
    username: 'user@example.com',
    password: 'example-secret-password',
    url: 'https://example.com/login',
    websites: [],
    modifiedAt: 1000,
  }))));
  session.lock();
  session.free();

  const backend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(backend),
    saveVaultCache: cache => saveVaultCache(cache, backend),
    clearVaultCache: () => clearVaultCache(backend),
    saveBiometricEnrollment: bio => saveBiometricEnrollment(bio, backend),
    clearBiometricEnrollment: () => clearBiometricEnrollment(backend),
    loadPrefs: () => loadPrefs(backend),
    savePrefs: prefs => savePrefs(prefs, backend),
  };
  await saveVaultCache({
    account: { uid: 'uid-nm2', email: 'user@example.com', cloud: 'hirz-bd58e:uid-nm2', lastSyncAt: 1000 },
    header,
    nameEnvelope: null,
    cursor: null,
    records: [{ id: recordId, envelope, updatedAt: { seconds: 1, nanoseconds: 0 } }],
  }, backend);

  let pingCount = 0;
  let unlockCalls = 0;
  let bridgeLaunches = 0;
  let hostMode = 'ok';
  let releasePendingUnlock = null;
  const nativeStore = new Map();
  const alarms = { async create() {}, async clear() {} };
  let clock = 10_000;

  const controller = createBackgroundController({
    storage,
    alarms,
    sessionManager: createSessionManager({ alarms }),
    now: () => clock,
    pingTimeout: 50, unlockTimeout: 100,
    launchBiometricBridge: async () => {
      bridgeLaunches += 1;
      return { errorKey: 'passkey.failed' };
    },
    sendNative: async payload => {
      if (payload.action === 'ping') {
        pingCount += 1;
        if (hostMode === 'hang') return new Promise(() => {});
        return hostMode === 'missing' ? null : { ok: true, available: true };
      }
      if (payload.action === 'enroll') {
        nativeStore.set(payload.vaultId, payload.secret);
        return { ok: true };
      }
      if (payload.action === 'unlock') {
        unlockCalls += 1;
        if (hostMode === 'missing') return null;
        if (hostMode.startsWith('passkey.')) return { ok: false, errorKey: hostMode };
        if (hostMode === 'cancel') return { ok: false, errorKey: 'passkey.canceled' };
        if (hostMode === 'deferred') {
          await new Promise(resolve => { releasePendingUnlock = resolve; });
        }
        const secret = nativeStore.get(payload.vaultId);
        return secret ? { ok: true, secret } : { ok: false, errorKey: 'passkey.failed' };
      }
      return { ok: true };
    },
  });

  await controller.handleMessage({ action: 'hirz:unlockVault', masterPassword });
  await controller.handleMessage({ action: 'hirz:enrollNativeBiometric', masterPassword });
  await controller.handleMessage({ action: 'hirz:lockVault' });

  const contentSender = { id: 'ext', tab: { id: 42 }, url: 'https://example.com/login' };

  // enrollNativeBiometric warmed availability cache: first getMatchesForTab avoids redundant ping
  const m1 = await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, contentSender);
  const m2 = await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, contentSender);
  assert.equal(m1.biometricEnabled, true);
  assert.equal(m1.biometricProvider, 'native');
  assert.equal(m1.nativeBiometricReady, true);
  assert.equal(m2.nativeBiometricReady, true);
  assert.equal(pingCount, 0);

  // Explicit probe refreshes availability cache
  const probed = await controller.handleMessage({ action: 'hirz:probeNativeBiometric' });
  assert.deepEqual(probed, { ok: true, available: true });
  assert.equal(pingCount, 1);

  // Repeated getMatchesForTab within TTL still uses cached readiness
  await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, contentSender);
  assert.equal(pingCount, 1);

  // Concurrent inline biometric unlock requests deduplicate into one native prompt
  hostMode = 'deferred';
  const reqA = controller.handleMessage({ action: 'hirz:unlockBiometricInline' }, contentSender);
  const reqB = controller.handleMessage({ action: 'hirz:unlockBiometricInline' }, contentSender);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(unlockCalls, 1);
  releasePendingUnlock();
  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.deepEqual(resA, { ok: true });
  assert.deepEqual(resB, { ok: true });
  assert.equal(controller.isUnlocked(), true);
  assert.equal(bridgeLaunches, 0);

  // When native biometric is canceled, never fall back to popup bridge window
  await controller.handleMessage({ action: 'hirz:lockVault' });
  hostMode = 'cancel';
  const cancelRes = await controller.handleMessage({ action: 'hirz:unlockBiometricInline' }, contentSender);
  assert.deepEqual(cancelRes, { ok: false, errorKey: 'passkey.canceled', errorType: 'passkey.canceled' });
  assert.equal(bridgeLaunches, 0);

  // When native host is unavailable (disconnected), mark unavailable and skip popup bridge
  hostMode = 'missing';
  const missingRes = await controller.handleMessage({ action: 'hirz:unlockBiometricInline' }, contentSender);
  assert.deepEqual(missingRes, { ok: false, errorKey: 'passkey.failed', nativeUnavailable: true,
    errorType: 'NoAnswerFromWindowsApp' });
  assert.equal(bridgeLaunches, 0);

  const afterMissing = await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, contentSender);
  assert.equal(afterMissing.nativeBiometricReady, false);
  assert.equal(pingCount, 1);

  // Negative entries expire quickly. Explicit reads also bypass a fresh negative once.
  clock += 3100;
  hostMode = 'ok';
  const recovered = await controller.handleMessage({ action: 'hirz:getMatchesForTab' }, contentSender);
  assert.equal(recovered.nativeBiometricReady, true);
  assert.equal(pingCount, 2);
  hostMode = 'hang';
  assert.equal((await controller.handleMessage({ action: 'hirz:probeNativeBiometric' })).available, false);
  hostMode = 'ok';
  const explicit = () => controller.handleMessage({ action: 'hirz:getMatchesForTab', explicit: true }, contentSender);
  assert.ok((await explicit()).nativeBiometricReady);
  clock += 299_000;
  await explicit();
  assert.equal(pingCount, 4);
  clock += 1100;
  await explicit();
  assert.equal(pingCount, 5);
  const unlock = () => controller.handleMessage({ action: 'hirz:unlockBiometricInline' }, contentSender);
  hostMode = 'passkey.windowsCanceled';
  assert.equal((await unlock()).errorKey, 'passkey.canceled');
  hostMode = 'passkey.windowsBusy';
  assert.equal((await unlock()).errorKey, 'passkey.windowsBusy');
  hostMode = 'passkey.windowsUnavailable';
  assert.equal((await unlock()).nativeUnavailable, true);
  for (const manual of [false, true]) {
    hostMode = 'deferred';
    releasePendingUnlock = null;
    const pending = unlock();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releasePendingUnlock, 'function');
    if (manual) await controller.handleMessage({ action: 'hirz:lockVault' });
    assert.equal((await pending).errorKey, manual ? 'passkey.canceled' : 'passkey.timeout');
    releasePendingUnlock();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller.isUnlocked(), false);
  }
  hostMode = 'ok';
  assert.ok((await unlock()).ok);
});

async function withOverlayDom(run) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHtmlInput = globalThis.HTMLInputElement;
  const prevForm = globalThis.HTMLFormElement;
  const prevShadowRoot = globalThis.ShadowRoot;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;

  class MockNode {
    constructor(tagName = '') {
      this.tagName = tagName;
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.attributes = new Map();
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.className = '';
      this.type = '';
      this.value = '';
      this.dir = 'ltr';
      this.isConnected = true;
      this._textContent = '';
      const self = this;
      this.classList = {
        add(cls) {
          const set = new Set(self.className.split(/\s+/).filter(Boolean));
          set.add(cls);
          self.className = [...set].join(' ');
        },
        remove(cls) {
          self.className = self.className.split(/\s+/).filter(c => c && c !== cls).join(' ');
        },
        contains(cls) {
          return self.className.split(/\s+/).includes(cls);
        },
      };
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
    }
    get textContent() {
      if (this._textContent) return this._textContent;
      return this.children.map(c => c.textContent ?? '').join('');
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.children.push(child);
      }
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      this.isConnected = false;
    }
    attachShadow() {
      const shadowRoot = new MockNode('#shadow');
      this.shadowRoot = shadowRoot;
      return shadowRoot;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(type, list.filter(item => item !== fn));
    }
    async dispatchAsync(type, event = {}) {
      const evt = {
        preventDefault() {},
        stopPropagation() {},
        composedPath() { return [this]; },
        ...event,
      };
      for (const fn of this.listeners.get(type) ?? []) {
        await fn(evt);
      }
    }
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const visit = node => {
        for (const child of node.children || []) {
          if (cls && child.classList?.contains(cls)) return child;
          const nested = visit(child);
          if (nested) return nested;
        }
        return null;
      };
      return visit(this);
    }
    querySelectorAll(selector) {
      const results = [];
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const visit = node => {
        for (const child of node.children || []) {
          if (
            (cls && child.classList?.contains(cls)) ||
            (!cls && (selector === '*' || child.tagName === selector))
          ) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return results;
    }
    hasAttribute(k) { return this.attributes.has(k); }
    focus() {}
    dispatchEvent() {}
    contains(target) {
      if (this === target) return true;
      return this.children.some(child => child.contains?.(target));
    }
    getBoundingClientRect() {
      return { left: 40, top: 60, right: 280, bottom: 96, width: 240, height: 36 };
    }
  }

  class MockHTMLInputElement extends MockNode {
    constructor() {
      super('input');
    }
  }

  const rootElement = new MockNode('html');
  globalThis.HTMLFormElement = class extends MockNode {};
  globalThis.HTMLInputElement = MockHTMLInputElement;
  globalThis.ShadowRoot = class MockShadowRoot {};
  globalThis.getComputedStyle = () => ({ direction: 'ltr', display: 'block', visibility: 'visible' });
  globalThis.requestAnimationFrame = cb => { cb(); return 1; };
  globalThis.document = {
    documentElement: rootElement,
    activeElement: null,
    createElement: tag => (tag === 'input' ? new MockHTMLInputElement() : new MockNode(tag)),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: text => {
      const node = new MockNode('#text');
      node.textContent = text;
      return node;
    },
    querySelectorAll: selector => rootElement.querySelectorAll(selector),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    await run({ rootElement, MockHTMLInputElement });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLInputElement = prevHtmlInput;
    globalThis.HTMLFormElement = prevForm;
    globalThis.ShadowRoot = prevShadowRoot;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

test('A session change during an asynchronous fill blocks secret delivery and clipboard writes', async () => {
  const sender = { tab: { id: 7 }, url: 'https://github.com/login' };
  for (const kind of ['login', 'username', 'password', 'copy', 'autoCopy', 'totp', 'popup']) {
    let session = {};
    const outputs = [];
    const controller = createBackgroundController({
      sessionManager: {
        isUnlocked: () => Boolean(session),
        getSession: () => session,
        setAutoLockMinutes: async () => {},
        touchActivity: async () => { session = null; },
      },
      storage: {
        loadPrefs: async () => ({ autoCopyTotp: true }),
        loadVaultCache: async () => ({ records: [{ id: 'one' }] }),
      },
      cryptoOps: {
        openRecordSummary: () => ({ type: 'password', websites: ['https://github.com'], hasTotp: true }),
        openRecordField: () => 'fixture',
        openRecordTotpCode: async () => {
          if (kind === 'autoCopy' || kind === 'popup') session = {};
          return { code: '123456' };
        },
      },
      tabs: { get: async () => ({ url: sender.url }), sendMessage: async () => outputs.push('message') },
      copyCode: async () => outputs.push('clipboard'),
    });
    const result = kind === 'popup'
      ? await controller.handleMessage({ action: 'hirz:fillTab', id: 'one', tabId: 7, origin: 'https://github.com', kind: 'login' })
      : await controller.handleMessage({ action: 'hirz:getFillCredentials', id: 'one', kind }, sender);
    assert.deepEqual(result, { ok: false, errorKey: 'error.locked' }, kind);
    assert.deepEqual(outputs, []);
  }
});

test('Editable menus dispatch only known actions to the clicked frame', async () => {
  const items = [];
  await installMenus({ removeAll: async () => {}, create: item => items.push(item) }, 'ar');
  assert.equal(items[0].title, 'HirzPass');
  assert.equal(items.length, 6);
  const calls = [];
  const tabs = { sendMessage: (...args) => calls.push(args) };
  for (const [index, kind] of ['login', 'username', 'password', 'copy', 'generate'].entries()) {
    const item = items[index + 1];
    assert.deepEqual(item.contexts, ['editable']);
    assert.equal(item.title, translate('ar', 'menu.' + kind));
    await dispatchCommand(tabs, { menuItemId: item.id, editable: true, frameId: 3 }, { id: 9 });
    assert.deepEqual(calls[index], [9, { action: 'hirz:contextFill', kind }, { frameId: 3 }]);
  }
  await dispatchCommand(tabs, { menuItemId: 'hirz-login', editable: false }, { id: 9 });
  await dispatchCommand(tabs, 'unknown');
  assert.equal(calls.length, 5);
});

async function popupFillHarness() {
  let receive;
  const origin = 'https://site.test';
  const runtime = {
    id: 'ext', onMessage: { addListener(fn) { receive = fn; } },
    sendMessage: async () => ({ ok: true }),
  };
  runInNewContext(await readFile(new URL('dist-extension/content.js', ROOT), 'utf8'), {
    chrome: { runtime }, location: { origin }, document, window, HTMLInputElement, HTMLFormElement,
    ShadowRoot, getComputedStyle, Event, requestAnimationFrame, MutationObserver: class { observe() {} },
    setTimeout() {}, clearTimeout() {},
  });
  return (kind, extra = {}) => {
    let result;
    receive({ action: 'hirz:fillFromPopup', origin, kind, username: 'alice', password: 'fixture',
      value: 'generated', totpCode: '123456', ...extra }, { id: runtime.id }, response => { result = response; });
    return result;
  };
}

test('popup never substitutes a username anchor for a generated password or OTP', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const user = new MockHTMLInputElement();
    user.type = 'email';
    document.activeElement = user;
    rootElement.append(user);
    const fill = await popupFillHarness();
    for (const kind of ['generated', 'totp']) {
      assert.equal(fill(kind).errorKey, 'autofill.noFields');
      assert.equal(user.value, '');
    }
    assert.equal(fill('login').ok, true);
    assert.equal(user.value, 'alice');
  });
});

test('paired login fill covers sibling wrappers without a form, from either field and from the popup', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const div = () => document.createElement('div');
    const field = type => Object.assign(new MockHTMLInputElement(), { type });
    const user = field('email');
    const pass = field('password');
    const page = div();
    const left = div();
    const right = div();
    const outer = div();
    const inner = div();
    left.append(user);
    right.append(inner);
    inner.append(pass);
    outer.append(left, right);
    page.append(outer);
    rootElement.append(page);
    const values = { username: 'alice', password: 'fixture' };
    for (const anchor of [user, pass]) {
      assert.deepEqual(Object.keys(prepareFill(anchor, 'login').apply(values)).sort(), ['password', 'username']);
      [user.value, pass.value] = ['', ''];
    }
    const search = Object.assign(field('text'), { name: 'q' });
    const hidden = Object.assign(field('text'), { name: 'username', hidden: true });
    const disabled = Object.assign(field('email'), { disabled: true });
    left.append(search, hidden, disabled);
    prepareFill(pass, 'login').apply(values);
    assert.deepEqual([user.value, pass.value, search.value, hidden.value, disabled.value], ['alice', 'fixture', '', '', '']);
    [user.value, pass.value] = ['', ''];
    const fill = await popupFillHarness();
    for (const active of [user, pass, null]) {
      document.activeElement = active;
      assert.equal(fill('login').ok, true);
      assert.deepEqual([user.value, pass.value], ['alice', 'fixture']);
      [user.value, pass.value] = ['', ''];
    }
  });
});

test('paired login fill keeps multi-step pages and unrelated groups single-field', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const div = () => document.createElement('div');
    const field = type => Object.assign(new MockHTMLInputElement(), { type });
    const [a, b, c] = [div(), div(), div()];
    const user = field('email');
    a.append(user);
    rootElement.append(a);
    assert.deepEqual(Object.keys(prepareFill(user, 'login').apply({ username: 'alice', password: 'fixture' })), ['username']);
    a.replaceChildren();
    const pass = field('password');
    b.append(pass);
    c.append(a);
    a.append(user);
    rootElement.replaceChildren();
    const page = div();
    page.append(c, b);
    const second = field('password');
    const extra = div();
    extra.append(second);
    page.append(extra);
    rootElement.append(page);
    const filled = prepareFill(user, 'login').apply({ username: 'alice', password: 'fixture' });
    assert.deepEqual(Object.keys(filled), ['username']);
    assert.deepEqual([pass.value, second.value], ['', '']);
  });
});

test('popup refuses unrelated focus, ambiguous forms and wrong origins, honors the active form', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const search = new MockHTMLInputElement();
    search.type = 'search';
    rootElement.append(search);
    const fields = [1, 2].map(() => {
      const input = new MockHTMLInputElement();
      input.type = 'password';
      input.form = new HTMLFormElement('form');
      input.form.append(input);
      rootElement.append(input.form);
      return input;
    });
    const fill = await popupFillHarness();
    for (const active of [search, null]) {
      document.activeElement = active;
      assert.equal(fill('login').ok, false);
    }
    document.activeElement = fields[1];
    assert.equal(fill('login', { origin: 'https://site.test:8443' }).ok, false);
    assert.equal(fill('login').ok, true);
    assert.deepEqual(fields.map(input => input.value), ['', 'fixture']);
    fields[1].setAttribute('autocomplete', 'new-password');
    assert.equal(fill('login').ok, false);
    assert.equal(fill('generated').ok, true);
    assert.equal(fields[1].value, 'generated');
    fields[1].type = 'text';
    fields[1].setAttribute('autocomplete', 'one-time-code');
    assert.equal(fill('totp').ok, true);
    assert.equal(fields[1].value, '123456');
  });
});

test('credential detection rejects hidden, disabled, search and misleading autocomplete inputs', async () => {
  await withOverlayDom(async ({ MockHTMLInputElement }) => {
    for (const properties of [{ hidden: true }, { disabled: true }, { readOnly: true }, { isConnected: false },
      { type: 'search' }, { name: 'search_query' }, { matches: selector => selector.includes(':disabled') }]) {
      const input = Object.assign(new MockHTMLInputElement(), { type: 'text' }, properties);
      input.setAttribute('autocomplete', 'username');
      assert.equal(classifyInput(input), null);
    }
    const fake = new MockHTMLInputElement();
    fake.type = 'text';
    fake.setAttribute('autocomplete', 'current-password');
    assert.equal(classifyInput(fake), null);
    fake.type = 'password';
    fake.setAttribute('autocomplete', 'username');
    assert.equal(classifyInput(fake), null);
    fake.type = 'email';
    fake.setAttribute('autocomplete', 'one-time-code');
    assert.equal(classifyInput(fake), null);
  });
});

// The same forms as for the Android app. A login is never lost: in doubt HirzPass shows itself.
test('the email and phone of an address get no login by themselves, and every login keeps it', async () => {
  const forms = JSON.parse(await readFile('tests/fixtures/address-forms.json', 'utf8'));
  assert.ok(forms.filter(form => form.offers).length > 10 && forms.filter(form => !form.offers).length > 5);
  for (const { name, offers, at, fields } of forms) {
    // Pages also divide their fields into boxes, with a form around them or without one.
    for (const layout of ['form', 'no form', 'form with boxes', 'boxes']) {
      const inForm = layout.startsWith('form');
      await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
        const form = new HTMLFormElement('form');
        let box = null;
        const inputs = fields.map(field => {
          const input = Object.assign(new MockHTMLInputElement(), { type: field.type || 'text', name: field.name, id: field.name,
            hidden: Boolean(field.hidden), labels: field.label ? [{ textContent: field.label }] : [], form: inForm ? form : null });
          if (field.autocomplete) input.setAttribute('autocomplete', field.autocomplete);
          const line = document.createElement('div');
          line.append(input);
          if (!layout.includes('boxes') || !box || box.children.length === 3) form.append(box = document.createElement('div'));
          box.append(line);
          return input;
        });
        rootElement.append(form);
        const input = inputs.find(input => input.name === at);
        assert.equal(classifyInput(input), 'username', name); // Saving and filling on request still know it.
        assert.equal(offersLogin(input), offers, `${name}, ${layout}`);
        for (const other of inputs.filter(input => input.type === 'password' && !input.hidden)) assert.equal(offersLogin(other), true, name);
        const overlay = createAutofillOverlay({
          getConfig: async () => ({}),
          fetchMatches: async () => ({ ok: true, unlocked: true, matches: [{ id: 'one' }] }),
          fetchCredentials: async () => ({ ok: true, username: 'alice', password: 'fixture' }),
        });
        overlay.syncInputs(scanLoginInputs(document));
        assert.equal(await overlay.quickFill(input), true, name);
        assert.equal(input.value, 'alice', `${name}: the owner asked for it`);
        overlay.destroy();
      });
    }
  }
});

test('popup ignores unrelated forms, numeric fields and misleading neighbors', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const form = new HTMLFormElement('form');
    form.id = 'newsletter';
    const email = Object.assign(new MockHTMLInputElement(), { type: 'email', form });
    const numeric = Object.assign(new MockHTMLInputElement(), { type: 'text', inputMode: 'numeric', maxLength: 6 });
    const arbitrary = Object.assign(new MockHTMLInputElement(), { type: 'text', name: 'description' });
    const password = Object.assign(new MockHTMLInputElement(), { type: 'password' });
    form.append(email);
    rootElement.append(form, numeric, arbitrary, password);
    const fill = await popupFillHarness();
    document.activeElement = email;
    assert.equal(fill('login').ok, false);
    document.activeElement = numeric;
    assert.equal(fill('totp').ok, false);
    document.activeElement = password;
    assert.equal(fill('login').ok, true);
    assert.deepEqual([email.value, numeric.value, arbitrary.value, password.value], ['', '', '', 'fixture']);
    password.setAttribute('autocomplete', 'current-password');
    assert.equal(fill('generated').ok, false);
    assert.equal(password.value, 'fixture');
  });
});

test('popup keeps unowned inputs out of unrelated forms and shadow roots', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const pass = Object.assign(new MockHTMLInputElement(), { type: 'password' });
    const other = Object.assign(new MockHTMLInputElement(), { type: 'email', form: new HTMLFormElement('form') });
    const shadow = document.createElement('div');
    const shadowUser = Object.assign(new MockHTMLInputElement(), { type: 'email' });
    shadow.attachShadow().append(shadowUser);
    rootElement.append(other, pass, shadow);
    const fill = await popupFillHarness();
    document.activeElement = pass;
    assert.equal(fill('login').ok, true);
    assert.deepEqual([pass.value, other.value, shadowUser.value], ['fixture', '', '']);
    pass.value = '';
    document.activeElement = shadow;
    shadow.shadowRoot.activeElement = shadowUser;
    assert.equal(fill('login').ok, true);
    assert.deepEqual([pass.value, other.value, shadowUser.value], ['', '', 'alice']);
  });
});

test('inline quick fill retains the original form during account lookup', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const form = new HTMLFormElement('form');
    const other = new HTMLFormElement('form');
    const pass = Object.assign(new MockHTMLInputElement(), { type: 'password', form });
    rootElement.append(form, other);
    form.append(pass);
    const overlay = createAutofillOverlay({
      getConfig: async () => ({}),
      fetchMatches: async () => {
        form.replaceChildren();
        pass.form = other;
        other.append(pass);
        return { ok: true, unlocked: true, matches: [{ id: 'one' }] };
      },
      fetchCredentials: async () => ({ ok: true, password: 'fixture' }),
    });
    overlay.syncInputs(scanLoginInputs());
    assert.equal(await overlay.quickFill(pass), false);
    assert.equal(pass.value, '');
    overlay.destroy();
  });
});

test('inline actions require a compatible anchor and preserve scope across credential reads and writes', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const form = new HTMLFormElement('form');
    const user = Object.assign(new MockHTMLInputElement(), { type: 'email', form });
    const pass = Object.assign(new MockHTMLInputElement(), { type: 'password', form });
    rootElement.append(form);
    form.append(user, pass);
    let mutate = () => {};
    const overlay = createAutofillOverlay({
      getConfig: async () => ({}),
      fetchMatches: async () => ({ ok: true, unlocked: true, matches: [{ id: 'one' }] }),
      fetchCredentials: async () => { mutate(); return { ok: true, username: 'alice', password: 'fixture' }; },
    });
    overlay.syncInputs(scanLoginInputs(document));
    await overlay.quickFill(user, 'password');
    await overlay.quickFill(pass, 'username');
    assert.deepEqual([user.value, pass.value], ['', '']);
    pass.setAttribute('autocomplete', 'section-other current-password');
    await overlay.quickFill(user);
    assert.deepEqual([user.value, pass.value], ['alice', '']);
    user.value = '';
    pass.removeAttribute('autocomplete');
    mutate = () => { pass.form = new HTMLFormElement('form'); };
    await overlay.quickFill(pass);
    assert.deepEqual([user.value, pass.value], ['', '']);
    pass.form = form;
    mutate = () => { pass.disabled = true; };
    await overlay.quickFill(user);
    assert.equal(pass.value, '');
    pass.disabled = false;
    mutate = () => {};
    user.dispatchEvent = () => { pass.type = 'search'; };
    await overlay.quickFill(user);
    assert.equal(pass.value, '');
    pass.type = 'password';
    pass.focus = () => { pass.readOnly = true; };
    await overlay.quickFill(pass, 'password');
    assert.equal(pass.value, '');
    overlay.destroy();
  });
});

test('Quick fill unlocks once, scopes menu actions and filters OTP accounts', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const user = new MockHTMLInputElement();
    user.type = 'email';
    const password = new MockHTMLInputElement();
    password.type = 'password';
    const otp = new MockHTMLInputElement();
    otp.inputMode = 'numeric';
    otp.maxLength = 6;
    otp.name = 'postalCode';
    assert.equal(classifyInput(otp), null);
    otp.name = '';
    assert.equal(classifyInput(otp), 'totp');
    rootElement.append(password, otp);
    assert.equal(findRelatedFields(password).totpInput, null);
    assert.equal(findRelatedFields(otp).totpInput, otp);
    rootElement.replaceChildren();
    otp.inputMode = '';
    otp.setAttribute('autocomplete', 'one-time-code');
    assert.equal(classifyInput(otp), 'totp');
    const login = document.createElement('div');
    login.append(user, password);
    rootElement.append(login);
    let unlocked = false;
    let prompts = 0;
    const requests = [];
    const matches = [{ id: 'one', hasTotp: true }];
    const overlay = createAutofillOverlay({
      getConfig: async () => ({ lang: 'ar', dir: 'rtl' }),
      fetchMatches: async () => ({ ok: true, unlocked, biometricEnabled: true,
        biometricProvider: 'native', nativeBiometricReady: true, matches: unlocked ? matches : [] }),
      unlockBiometricInline: async () => {
        prompts++;
        unlocked = true;
        return { ok: true };
      },
      generatePassword: async () => ({ ok: true, password: 'generated' }),
      fetchCredentials: async (id, include, kind) => {
        requests.push([id, kind]);
        return { ok: true, username: 'test', password: 'secret', totpCode: '024681', copied: true };
      },
    });
    overlay.syncInputs(scanLoginInputs(document));
    const tabs = {
      query: async query => {
        assert.deepEqual(query, { active: true, currentWindow: true });
        return [{ id: 42 }];
      },
      sendMessage: (id, message, opts) => {
        assert.deepEqual([id, message.action, opts.frameId], [42, 'hirz:quickFill', 0]);
        return overlay.quickFill(password);
      },
    };
    for (const locked of [true, false]) {
      assert.equal(!unlocked, locked);
      user.value = password.value = '';
      await dispatchCommand(tabs, 'hirz-quick-fill');
      assert.equal(prompts, 1);
      assert.equal(user.value, 'test');
      assert.equal(password.value, 'secret');
      assert.deepEqual(requests.slice(-2), [['one', 'login'], ['one', 'autoCopy']]);
    }
    user.value = password.value = '';
    await overlay.quickFill(user, 'username');
    assert.equal(user.value, 'test');
    assert.equal(password.value, '');
    user.value = '';
    await overlay.quickFill(password, 'password');
    assert.equal(user.value, '');
    assert.equal(password.value, 'secret');
    await overlay.quickFill(password, 'generate');
    assert.equal(password.value, 'generated');
    await overlay.quickFill(user, 'copy');
    assert.deepEqual(requests.at(-1), ['one', 'copy']);
    matches.unshift({ id: 'other', hasTotp: false });
    rootElement.appendChild(otp);
    overlay.syncInputs(scanLoginInputs(document));
    const shadow = rootElement.children.find(node => node.getAttribute('data-hirz-host') === 'overlay').shadowRoot;
    assert.equal(shadow.querySelector('.hirz-notice').dir, 'rtl');
    await shadow.querySelectorAll('.hirz-badge').at(-1).dispatchAsync('click');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(requests.at(-1), ['one', 'totp']);
    assert.equal(otp.value, '024681');
    assert.equal(password.value, 'generated');
    assert.equal(user.value, '');
    overlay.destroy();
  });
});

test('Inline overlay lock icon performs single-click native biometric unlock and clean fallback', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    let unlocked = false;
    let bioClicks = 0;
    let reads = 0;
    let pauseRead;
    let invalidated = false;
    let releaseBio = null;
    let nextBioResult = { ok: true };
    let currentMatches = [{ id: 'rec1', title: 'GitHub', username: 'octo@example.com', hasTotp: false }];
    const filledCalls = [];

    const usernameInput = new MockHTMLInputElement();
    usernameInput.type = 'email';
    const passwordInput = new MockHTMLInputElement();
    passwordInput.type = 'password';
    const login = document.createElement('div');
    login.append(usernameInput, passwordInput);
    rootElement.append(login);

    const overlay = createAutofillOverlay({
      getConfig: async () => ({
        dir: 'ltr',
        strings: {
          autofillLabel: 'Fill with HirzPass',
          unlockBiometric: 'Unlock with Biometrics',
          masterPlaceholder: 'Master password',
          unlockBtn: 'Unlock',
          unlocking: 'Unlocking…',
          noMatches: translate('en', 'content.noMatches'),
          biometricCanceledFallback: translate('en', 'content.biometricCanceledFallback'),
          biometricFailedFallback: translate('en', 'content.biometricFailedFallback'),
          nativeUnavailableFallback: translate('en', 'content.nativeUnavailableFallback'),
        },
      }),
      fetchMatches: async () => {
        reads++;
        if (pauseRead) await pauseRead;
        if (invalidated) return { invalidated: true };
        return {
          ok: true,
          unlocked,
          biometricEnabled: true,
          biometricProvider: 'native',
          nativeBiometricReady: true,
          matches: unlocked ? currentMatches : [],
        };
      },
      fetchCredentials: async id => ({
        ok: true,
        username: id === 'rec2' ? 'second@example.com' : 'octo@example.com',
        password: id === 'rec2' ? 'pw2' : 'pw',
      }),
      unlockInline: async () => ({ ok: false }),
      unlockBiometricInline: async () => {
        bioClicks += 1;
        if (releaseBio === 'defer') {
          await new Promise(resolve => { releaseBio = resolve; });
        }
        if (nextBioResult.ok) unlocked = true;
        return nextBioResult;
      },
      onAutofilled(user, pass) {
        filledCalls.push({ user, pass });
      },
    });

    overlay.syncInputs([
      { input: usernameInput, kind: 'username' },
      { input: passwordInput, kind: 'password' },
    ]);
    const host = rootElement.children.find(node => node.getAttribute?.('data-hirz-host') === 'overlay');
    const allBadges = host.shadowRoot.querySelectorAll('.hirz-badge');
    const badge = allBadges[allBadges.length - 1];
    const dropdown = host.shadowRoot.querySelector('.hirz-dropdown');
    assert.ok(badge);
    assert.equal(dropdown.hidden, true);

    const flush = () => new Promise(resolve => setTimeout(resolve, 15));

    // Scenario 1: Single click triggers native unlock directly without showing intermediate dropdown,
    // shows loading state, blocks duplicate clicks, and auto-fills immediately when 1 match exists.
    releaseBio = 'defer';
    let resume;
    pauseRead = new Promise(resolve => { resume = resolve; });
    await badge.dispatchAsync('click');
    await badge.dispatchAsync('click');
    assert.equal(reads, 1);
    assert.equal(badge.disabled, true);
    resume();
    pauseRead = null;
    await flush();
    assert.equal(bioClicks, 1);
    assert.equal(badge.classList.contains('is-loading'), true);
    assert.equal(badge.disabled, true);
    assert.equal(dropdown.hidden, true);

    await badge.dispatchAsync('click');
    assert.equal(bioClicks, 1);

    releaseBio();
    await flush();

    assert.equal(badge.classList.contains('is-loading'), false);
    assert.equal(badge.disabled, false);
    assert.equal(dropdown.hidden, true);
    assert.equal(usernameInput.value, 'octo@example.com');
    assert.equal(passwordInput.value, 'pw');
    assert.deepEqual(filledCalls, [{ user: 'octo@example.com', pass: 'pw' }]);
    assert.equal(dropdown.querySelector('.hirz-dd-unlock'), null);

    // Scenario 1b: When 2+ matches exist after single-click unlock, show picker dropdown
    unlocked = false;
    usernameInput.value = '';
    passwordInput.value = '';
    currentMatches = [
      { id: 'rec1', title: 'GitHub', username: 'octo@example.com', hasTotp: false },
      { id: 'rec2', title: 'GitHub Work', username: 'second@example.com', hasTotp: true },
    ];
    await badge.dispatchAsync('click');
    await flush();
    assert.equal(dropdown.hidden, false);
    assert.equal(dropdown.querySelectorAll('.hirz-dd-item').length, 2);
    assert.equal(usernameInput.value, '');
    assert.equal(passwordInput.value, '');

    // Scenario 1c: When 0 matches exist after single-click unlock, show empty no-matches state
    overlay.closeDropdown();
    unlocked = false;
    currentMatches = [];
    await badge.dispatchAsync('click');
    await flush();
    assert.equal(dropdown.hidden, false);
    assert.equal(dropdown.querySelectorAll('.hirz-dd-item').length, 0);
    assert.equal(dropdown.querySelector('.hirz-dd-empty').textContent, translate('en', 'content.noMatches'));

    // Scenario 2: Cancel falls back to Master Password dropdown with clear fallback status message
    overlay.closeDropdown();
    unlocked = false;
    nextBioResult = { ok: false, errorKey: 'passkey.canceled' };
    await badge.dispatchAsync('click');
    await flush();
    assert.equal(dropdown.hidden, false);
    assert.ok(dropdown.querySelector('.hirz-dd-unlock'));
    assert.equal(dropdown.querySelector('.hirz-dd-error').hidden, false);
    assert.equal(
      dropdown.querySelector('.hirz-dd-error').textContent,
      translate('en', 'content.biometricCanceledFallback'),
    );
    assert.ok(dropdown.querySelector('.hirz-dd-bio-btn'));

    // Scenario 3: Native host unavailable falls back cleanly and hides unavailable biometric button
    overlay.closeDropdown();
    nextBioResult = { ok: false, errorKey: 'passkey.failed', nativeUnavailable: true };
    await badge.dispatchAsync('click');
    await flush();
    assert.equal(dropdown.querySelector('.hirz-dd-error').hidden, false);
    assert.equal(
      dropdown.querySelector('.hirz-dd-error').textContent,
      translate('en', 'content.nativeUnavailableFallback'),
    );
    assert.equal(dropdown.querySelector('.hirz-dd-bio-btn'), null);

    overlay.closeDropdown();
    host.remove();
    overlay.syncInputs([{ input: passwordInput }]);
    const remounted = rootElement.children.at(-1);
    assert.notEqual(remounted, host);
    const fresh = remounted.shadowRoot.querySelector('.hirz-badge');
    assert.ok(fresh.isConnected && fresh !== badge);
    const beforeReplacement = bioClicks;
    pauseRead = new Promise(resolve => { resume = resolve; });
    await fresh.dispatchAsync('click');
    passwordInput.isConnected = false;
    overlay.syncInputs([{ input: usernameInput }]);
    resume();
    pauseRead = null;
    await flush();
    assert.equal(bioClicks, beforeReplacement);
    assert.equal(fresh.disabled, false);
    invalidated = true;
    const replacement = remounted.shadowRoot.querySelectorAll('.hirz-badge').at(-1);
    await replacement.dispatchAsync('click');
    await flush();
    assert.match(remounted.shadowRoot.querySelector('.hirz-dropdown').textContent, /Refresh this page/);
    assert.equal(bioClicks, beforeReplacement);
    overlay.destroy();
    await flush();
  });
});

test('Inline generator uses the popup WASM entropy path without a weak fallback', async () => {
  const source = path => readFile(new URL(path, ROOT), 'utf8');
  assert.match(await source('web/wasm/vault.js'), /crypto\.getRandomValues/);
  assert.match(await source('extension/src/content/index.js'), /sendRuntimeMessage\('hirz:generatePassword'/);
  assert.doesNotMatch(await source('extension/src/content/generator.js'), /Math\.random|localStorage|console\./);
});

test('Inline generation requires explicit use, scopes confirmation and captures signup and change submissions', async () => {
  await withOverlayDom(async ({ rootElement, MockHTMLInputElement }) => {
    const handlers = new Map();
    document.addEventListener = (name, fn) => handlers.set(name, fn);
    const captures = [];
    const detector = createSaveDetector({ onCapture: candidate => captures.push(candidate) });
    const events = [];
    const form = new HTMLFormElement('form');
    function field(autocomplete, owner = form) {
      const input = new MockHTMLInputElement();
      input.type = 'password';
      input.form = owner;
      input.setAttribute('autocomplete', autocomplete);
      input.dispatchEvent = event => {
        assert.ok(event.bubbles && event.composed);
        events.push([input, event.type]);
        handlers.get(event.type)?.({ target: input });
      };
      owner.append(input);
      return input;
    }
    const user = field('username');
    user.type = 'email';
    user.value = 'user@example.test';
    const current = field('current-password');
    current.value = 'original';
    const target = field('new-password');
    const confirm = field('new-password');
    const separateSection = field('section-other new-password');
    const unrelated = field('new-password', new HTMLFormElement('form'));
    form.querySelector = () => current;
    rootElement.append(form, unrelated.form);
    let resolveFirst;
    let generatorUnlocked = true;
    const requests = [];
    const overlay = createAutofillOverlay({
      getConfig: async () => ({ lang: 'ar', dir: 'rtl', theme: 'dark' }),
      fetchMatches: async () => ({ ok: true, unlocked: generatorUnlocked, matches: [{ title: 'Saved' }] }),
      generatePassword: async settings => {
        requests.push(settings);
        if (requests.length === 1) return new Promise(resolve => { resolveFirst = resolve; });
        return { ok: true, password: 'fixture-' + requests.length };
      },
    });
    await overlay.openDropdown(current);
    const dropdown = rootElement.children.at(-1).shadowRoot.querySelector('.hirz-dropdown');
    assert.equal(dropdown.querySelector('.hirz-generate'), null);
    await overlay.openDropdown(target);
    assert.ok(dropdown.querySelector('.hirz-dd-item'));
    const action = dropdown.querySelector('.hirz-generate');
    assert.equal(action.textContent, translate('ar', 'generator.action'));
    await action.dispatchAsync('click');
    assert.equal(dropdown.dir, 'rtl');
    assert.equal(dropdown.getAttribute('data-theme'), 'dark');
    assert.deepEqual(requests[0], { length: 20, uppercase: true, lowercase: true, digits: true, symbols: true });
    const use = dropdown.querySelector('.hirz-dd-submit');
    assert.ok(use.disabled);
    const [slider, upper] = dropdown.querySelectorAll('input');
    slider.value = '24';
    await slider.dispatchAsync('input');
    upper.checked = false;
    await upper.dispatchAsync('change');
    assert.equal(requests.at(-1).length, 24);
    assert.equal(requests.at(-1).uppercase, false);
    resolveFirst({ ok: true, password: 'stale' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dropdown.querySelectorAll('output')[0].textContent, 'fixture-3');
    assert.equal(target.value + confirm.value, '');
    assert.equal(events.length, 0);
    detector.markAutofilled(user.value, current.value);
    await use.dispatchAsync('click');
    assert.equal(target.value, 'fixture-3');
    assert.equal(confirm.value, target.value);
    assert.equal(current.value, 'original');
    assert.equal(separateSection.value, '');
    assert.equal(unrelated.value, '');
    assert.deepEqual(events, [[target, 'input'], [target, 'change'], [confirm, 'input'], [confirm, 'change']]);
    assert.equal(captures.length, 0);
    handlers.get('submit')({ target: form });
    assert.deepEqual(captures, [{ username: user.value, password: target.value }]);
    current.disabled = true;
    user.value = 'signup@example.test';
    form.querySelector = () => user;
    handlers.get('submit')({ target: form });
    assert.deepEqual(captures[1], { username: user.value, password: target.value });
    generatorUnlocked = false;
    await overlay.openDropdown(target);
    await dropdown.querySelector('.hirz-generate').dispatchAsync('click');
    await new Promise(resolve => setImmediate(resolve));
    await dropdown.querySelector('.hirz-dd-submit').dispatchAsync('click');
    assert.equal(target.value, 'fixture-3');
    assert.ok(dropdown.querySelector('.hirz-dd-unlock'));
    detector.destroy();
    overlay.destroy();
  });
});

test('Windows Native Messaging registration and PowerShell script use one canonical manifest path', async () => {
  for (const key of [
    'content.biometricCanceledFallback',
    'content.biometricFailedFallback',
    'content.nativeUnavailableFallback',
  ]) {
    assert.ok(translate('en', key).length > 10, `missing en i18n key ${key}`);
    assert.ok(translate('ar', key).length > 10, `missing ar i18n key ${key}`);
  }

  const [regRs, hostMainRs, nsisHooks, psScript, windowsRs] = await Promise.all([
    readFile(new URL('crates/hirz-native-host/src/registration.rs', ROOT), 'utf8'),
    readFile(new URL('crates/hirz-native-host/src/main.rs', ROOT), 'utf8'),
    readFile(new URL('src-tauri/nsis/installer-hooks.nsh', ROOT), 'utf8'),
    readFile(new URL('scripts/register-native-host.ps1', ROOT), 'utf8'),
    readFile(new URL('src-tauri/src/windows.rs', ROOT), 'utf8'),
  ]);

  // All components standardize on app.hirz.vault\native-host\hirz-native-host.json and Chrome+Edge registry keys
  assert.match(regRs, /NATIVE_HOST_NAME.*app\.hirz\.vault/);
  assert.match(regRs, /Software\\Google\\Chrome\\NativeMessagingHosts\\app\.hirz\.vault/);
  assert.match(regRs, /Software\\Microsoft\\Edge\\NativeMessagingHosts\\app\.hirz\.vault/);
  assert.match(regRs, /\.join\("native-host"\)\s*\.join\("hirz-native-host\.json"\)/);

  assert.match(hostMainRs, /--register/);
  assert.match(windowsRs, /ensure_registered_for_current_app/);

  // NSIS hooks invoke hirz-native-host.exe --register instead of writing legacy $INSTDIR manifest registry paths
  assert.match(nsisHooks, /hirz-native-host\.exe"\s+--register/);
  assert.doesNotMatch(nsisHooks, /WriteRegStr[^\n]*\$INSTDIR\\hirz-native-host\.json/);

  // PowerShell script uses canonical path, preserves existing allowed_origins, and checks common installed locations
  assert.match(psScript, /app\.hirz\.vault\\native-host/);
  assert.match(psScript, /HirzPass\\hirz-native-host\.exe/);
  assert.match(psScript, /Programs\\HirzPass\\hirz-native-host\.exe/);
  assert.match(psScript, /allowed_origins/);
});

const origin = 'https://login.example.org:8443';
const sender = { id: 'fixture', frameId: 0, tab: { id: 9, url: origin }, url: origin + '/signin', origin };

test('settings persist interception across worker restarts and a website cannot change them', async () => {
  const backend = createMemoryStorageBackend();
  const storage = { loadPrefs: () => loadPrefs(backend), savePrefs: prefs => savePrefs(prefs, backend),
    loadVaultCache: async () => null };
  const controller = () => createBackgroundController({ storage, getFirebase: () => null });
  const bg = controller();
  assert.equal((await bg.ensurePrefsLoaded()).passkeysEnabled, true);
  const changes = { action: 'hirz:setPreferences', language: 'ar', theme: 'dark', passkeysEnabled: false };
  assert.equal((await bg.handleMessage(changes, sender)).ok, false);
  assert.equal((await bg.handleMessage({ ...changes, passkeysEnabled: 'false' })).ok, false);
  await Promise.all([bg.handleMessage(changes), bg.handleMessage({ action: 'hirz:setAutoLockMinutes', minutes: 15 })]);
  assert.deepEqual(await controller().ensurePrefsLoaded(),
    { language: 'ar', theme: 'dark', autoLockMinutes: 15, passkeysEnabled: false, autoCopyTotp: true });
});

test('WebAuthn scopes rely on Chrome metadata, full suffix rules, private tenants and secure contexts', () => {
  assert.deepEqual(relyingParty(sender), { origin, rp: 'login.example.org', related: false });
  assert.deepEqual(relyingParty(sender, 'EXAMPLE.org'), { origin, rp: 'example.org', related: false });
  for (const rp of ['notexample.org', 'ample.org', 'example.de', 'sub.login.example.org']) {
    assert.deepEqual(relyingParty(sender, rp), { origin, rp, related: true });
  }
  const check = (url, rp) => relyingParty({ tab: { id: 1, url }, frameId: 0 }, rp);
  assert.equal(check('http://localhost:3000').rp, 'localhost');
  assert.equal(check('https://a.b.co.uk', 'b.co.uk').rp, 'b.co.uk');
  assert.equal(check('https://www.bücher.de', 'bücher.de').rp, 'xn--bcher-kva.de');
  for (const rp of ['org', 'de', 'co.uk', 'localhost', '127.0.0.1', 'example.org:8443', 'example.org/',
    'example.org.', ' example.org', 'https://example.org', '@example.org', '', null]) {
    assert.throws(() => relyingParty(sender, rp), { name: 'SecurityError' });
  }
  for (const [url, rp] of [['https://a.co.uk', 'co.uk'], ['https://a.github.io', 'github.io'],
    ['https://a.pages.dev', 'pages.dev'], ['https://a.b.ck', 'b.ck'], ['http://example.org'],
    ['https://127.0.0.1'], ['https://[::1]'], ['data:text/plain,x']]) {
    assert.throws(() => check(url, rp), { name: 'SecurityError' });
  }
  for (const patch of [{ frameId: 1 }, { origin: 'null' }, { url: 'https://other.test' }, { tab: {} }]) {
    assert.throws(() => relyingParty({ ...sender, ...patch }), { name: 'SecurityError' });
  }
});

test('the list of related websites gives the same answers as on Android', async t => {
  const rows = JSON.parse(await readFile(new URL('android/app/src/test/resources/related-origins.json', ROOT), 'utf8'));
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  let request;
  const answer = make => { globalThis.fetch = async (...args) => { request = args; return make(); }; };
  for (const { case: name, origin, body, status = 200, type = 'application/json', allowed } of rows) {
    answer(() => new Response(body, { status, headers: { 'Content-Type': type } }));
    assert.equal(await isRelatedOrigin('example.com', origin), allowed, name);
  }
  const [url, { credentials, referrerPolicy, headers }] = request;
  assert.equal(url, 'https://example.com/.well-known/webauthn');
  assert.deepEqual({ credentials, referrerPolicy, headers },
    { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' } });

  const web = 'https://example.de';
  const list = JSON.stringify({ origins: [web] });
  const long = size => new Response(list + ' '.repeat(size - list.length), { headers: { 'Content-Type': 'application/json' } });
  answer(() => long(256 * 1024));
  assert.equal(await isRelatedOrigin('example.com', web), true);
  answer(() => long(256 * 1024 + 1));
  assert.equal(await isRelatedOrigin('example.com', web), false);
  answer(() => { throw new TypeError('Failed to fetch'); });
  assert.equal(await isRelatedOrigin('example.com', web), false);
  // A server that never answers, when the page is left.
  globalThis.fetch = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const lifetime = new AbortController();
  const waiting = isRelatedOrigin('example.com', web, lifetime.signal);
  lifetime.abort();
  assert.equal(await waiting, false);
});

function fakePort(name, sender) {
  const events = () => {
    let listener;
    return { addListener(fn) { listener = fn; }, emit: message => listener?.(message) };
  };
  return {
    name, sender, onMessage: events(), onDisconnect: events(), messages: [],
    postMessage(message) { this.messages.push(structuredClone(message)); },
    disconnect() { this.closed = true; },
    send(message) { return this.onMessage.emit(message); },
  };
}

test('real extension registration, fresh native UV, encrypted outbox and cross-platform assertion', async t => {
  await initWasm(await readFile(new URL('web/wasm/vault_bg.wasm', ROOT)));
  const masterPassword = 'fixture only for independent WebAuthn verification';
  const vault = VaultSession.create(encoder.encode(masterPassword));
  const header = JSON.parse(vault.headerJson());
  vault.free();
  const backend = createMemoryStorageBackend();
  const storage = {
    loadVaultCache: () => loadVaultCache(backend), saveVaultCache: c => saveVaultCache(c, backend),
    loadPrefs: () => loadPrefs(backend), savePrefs: p => savePrefs(p, backend),
    saveBiometricEnrollment: bio => saveBiometricEnrollment(bio, backend),
  };
  await storage.saveVaultCache({ account: makeFakeCipherFixture().account, header, records: [] });
  let refreshes = 0;
  let full = false;
  const write = storage.saveVaultCache;
  storage.saveVaultCache = async cache => { if (full) throw new Error('disk full'); return write(cache); };
  const runtime = { id: sender.id, getURL: path => 'chrome-extension://fixture/' + path,
    async sendMessage({ action }) { if (action === 'hirz:refresh') refreshes++; } };
  const previous = globalThis.chrome;
  globalThis.chrome = { runtime };
  t.after(() => { globalThis.chrome = previous; });
  let secret;
  let canceled = false;
  let deferHello;
  let prompts = 0;
  let bridges = 0;
  let syncs = 0;
  let online = false;
  const remote = [];
  const { uid, email, cloud } = makeFakeCipherFixture().account;
  let pings = 0;
  const sessions = createSessionManager();
  t.after(() => sessions.lock());
  const bg = createBackgroundController({
    storage, sessionManager: sessions,
    getFirebase: () => ({
      // Going offline keeps the persisted owner signed in while the access check is unavailable.
      async waitForAuthReady() { return { uid, email }; },
      async access() {
        syncs++;
        if (!online) throw Object.assign(new Error('offline'), { code: 'unavailable' });
        return { approved: true };
      },
      async getVault() { return { header }; },
      identity: () => cloud,
      async write(userId, vaultHeader, op) {
        assert.equal(userId, uid);
        assert.deepEqual(vaultHeader, header);
        assert.deepEqual(Object.keys(op).sort(), ['envelope', 'id', 'parent', 'revision']);
        const frame = { id: op.id, envelope: op.envelope };
        remote.push(structuredClone(frame));
        return frame;
      },
      async *pull() { yield remote; },
    }),
    launchBiometricBridge() { bridges++; },
    async sendNative({ action, ...payload }) {
      if (action === 'ping') { pings++; return { ok: true, available: true }; }
      if (action === 'enroll') { secret = payload.secret; return { ok: true }; }
      assert.equal(action, 'unlock');
      prompts++;
      if (deferHello) await deferHello;
      return canceled ? { ok: false } : { ok: true, secret };
    },
  });

  async function start(method, options) {
    const port = fakePort('hirz:passkey', sender);
    bg.connectPasskey(port);
    await port.send({ method, options, origin: 'https://evil.test', hash: 'untrusted' });
    const result = port.messages.at(-1);
    if (!result?.show) return { result };
    const url = runtime.getURL('passkey.html');
    const attach = patch => {
      const frame = fakePort('hirz:prompt:' + result.show, { ...sender, url, frameId: 7, ...patch });
      bg.connectPasskey(frame);
      return frame;
    };
    assert.ok(attach({ url: origin }).closed);
    assert.ok(attach({ tab: { id: 10 } }).closed);
    const frame = attach({});
    assert.ok(attach({}).closed);
    t.after(() => port.onDisconnect.emit());
    const confirm = async payload => {
      await frame.send({ action: 'confirm', ...payload });
      return port.closed ? port.messages.at(-1) : frame.messages.at(-1);
    };
    return { port, frame, confirm, prompt: frame.messages[0].prompt };
  }

  await bg.handleMessage({ action: 'hirz:unlockVault', masterPassword });
  assert.ok((await bg.handleMessage({ action: 'hirz:enrollNativeBiometric', masterPassword })).ok);
  await bg.handleMessage({ action: 'hirz:lockVault' });
  const challenge = Buffer.alloc(32, 4).toString('base64url');
  const rp = 'example.org';
  const create = { challenge, rp: { id: rp, name: 'Fixture' },
    user: { id: 'YQ', name: 'fixture@example.org', displayName: 'Fixture account' },
    extensions: { credProps: true }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] };
  const get = { challenge: Buffer.alloc(32, 5).toString('base64url'), rpId: rp, userVerification: 'required' };
  const operation = await start('create', create);
  assert.ok(operation.prompt.locked && operation.prompt.hello);
  const unlockedCreate = await operation.confirm({ action: 'unlock' });
  assert.equal(unlockedCreate.prompt.locked, false);
  assert.equal((await storage.loadVaultCache()).records.length, 0);
  assert.equal(prompts, 1);
  const before = syncs;
  const { credential } = await operation.confirm();
  assert.equal(bg.isUnlocked(), false, 'a vault that was opened only to save a passkey is locked again');
  assert.equal(prompts, 1);
  assert.equal(bridges, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(syncs > before);
  assert.ok(refreshes > 0, 'an open page of the extension shows the new passkey');
  assert.doesNotMatch(JSON.stringify(operation.port.messages), /sealedKey|keyId|scalar|seed|pkcs8|password|envelope/i);
  const checks = { expectedOrigin: origin, expectedRPID: rp, requireUserVerification: true };
  const registration = await verifyRegistrationResponse({ ...checks, response: credential, expectedChallenge: challenge });
  assert.ok(registration.verified);
  assert.equal(registration.registrationInfo.aaguid, '8f92fe5b-d775-4f7b-856c-e3c4187bb608');
  const stored = await storage.loadVaultCache();
  assert.equal(stored.records.length, 1);
  const [row] = stored.records;
  assert.deepEqual(stored.outbox[0].envelope, row.envelope);
  assert.doesNotMatch(JSON.stringify(stored), /siteKey|fixture@example|Fixture account|sealedKey/);

  online = true;
  assert.equal((await bg.handleMessage({ action: 'hirz:syncVault' })).ok, true);
  assert.deepEqual(remote, [row]);
  assert.equal((await storage.loadVaultCache()).outbox, undefined);
  online = false;

  // Exercise the actual summary, detail and Android snapshot paths used by the unified web/Windows UI.
  const previousSelf = globalThis.self;
  let reply;
  globalThis.self = { postMessage(message) { reply = message; } };
  try {
    await import('../web/src/crypto/worker.js');
    const call = async (op, ...args) => {
      await self.onmessage({ data: { id: 1, op, args } });
      assert.equal(reply.error, undefined);
      return reply.value;
    };
    await call('unlock', encoder.encode(masterPassword), header);
    const summary = await call('summary', row.id, row.envelope);
    assert.equal(summary.hasSiteKey, true);
    assert.equal(summary.username, create.user.name);
    const detail = await call('detail', row.id, row.envelope);
    assert.equal(detail.siteKey.id, credential.id);
    assert.equal(detail.siteKey.rp, rp);
    assert.ok(detail.siteKey.createdAt);
    assert.equal(detail.siteKey.sealedKey, undefined);
    const snapshot = await call('nativeSiteKey', row.id, row.envelope);
    assert.equal(snapshot.id, credential.id);
    assert.equal(snapshot.alg, -7);
    await call('lock');
  } finally { globalThis.self = previousSelf; }

  // A failed write is shown in the window. Nothing is stored, the website is not told anything, and the next try works.
  full = true;
  const failing = await start('create', { ...create, user: { ...create.user, id: 'Yg' } });
  assert.deepEqual(await failing.confirm(), { failed: true });
  assert.ok(!failing.port.closed);
  assert.equal((await storage.loadVaultCache()).records.length, 1);
  full = false;
  const beforeRetry = prompts;
  assert.ok((await failing.confirm()).credential);
  assert.equal(prompts, beforeRetry, 'the same check covers the second try');
  await storage.saveVaultCache(await storage.loadVaultCache().then(cache => ({ ...cache, records: [row], outbox: [] })));
  prompts = 1;

  assert.ok((await bg.handleMessage({ action: 'hirz:unlockVault', masterPassword })).ok);
  assert.deepEqual((await start('get', { ...get, allowCredentials: ['Yg'] })).result, { fallback: true });
  const related = 'example.de';
  const listed = { origins: [origin] };
  const asked = [];
  let list = null;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    asked.push(url);
    if (!list) throw new TypeError('offline');
    return Response.json(list);
  };
  t.after(() => { globalThis.fetch = previousFetch; });
  // An unlisted website sees the same with and without a passkey, and with an open and a closed vault: one request, no
  // look at the vault, and then the browser answers.
  const readVault = storage.loadVaultCache;
  for (const rpId of [related, 'example.net']) {
    asked.length = 0;
    storage.loadVaultCache = async () => { throw new Error('The vault was read'); };
    const outcome = await start('get', { ...get, rpId });
    storage.loadVaultCache = readVault;
    assert.deepEqual(outcome.result, { fallback: true });
    assert.deepEqual(asked, [`https://${rpId}/.well-known/webauthn`]);
  }
  asked.length = 0;
  const elsewhere = { ...create, rp: { id: related, name: 'Fixture' } };
  for (list of [null, {}, { origins: ['https://example.org'] }]) {
    assert.deepEqual((await start('create', elsewhere)).result, { fallback: true });
  }
  assert.deepEqual(new Set(asked), new Set(['https://example.de/.well-known/webauthn']));
  assert.deepEqual((await start('create', { ...create, rp: { id: 'de', name: 'Fixture' } })).result, { error: 'SecurityError' });
  list = listed;
  const shared = await start('create', elsewhere);
  assert.equal(shared.prompt.rp, related);
  assert.equal(shared.prompt.origin, origin);
  const made = await shared.confirm();
  const relatedChecks = { expectedOrigin: origin, expectedRPID: related, requireUserVerification: true };
  const relatedRegistration = await verifyRegistrationResponse({ ...relatedChecks, response: made.credential, expectedChallenge: challenge });
  assert.ok(relatedRegistration.verified);
  const signing = await start('get', { ...get, rpId: related });
  const relatedSigned = await signing.confirm({ id: made.credential.id });
  assert.ok((await verifyAuthenticationResponse({ ...relatedChecks, expectedChallenge: get.challenge,
    response: relatedSigned.credential, credential: relatedRegistration.registrationInfo.credential })).verified);
  list = {};
  assert.deepEqual((await start('get', { ...get, rpId: related })).result, { fallback: true }, 'signing in needs the list too');
  await storage.saveVaultCache({ ...await storage.loadVaultCache(), records: [row], outbox: [] });
  prompts = 1;
  const excluded = { ...create, excludeCredentials: [credential.id] };
  assert.deepEqual(await (await start('create', excluded)).confirm(), { error: 'InvalidStateError' });
  const auth = await start('get', { ...get, allowCredentials: [credential.id] });
  assert.equal(auth.prompt.accounts.length, 1);
  const signed = await auth.confirm({ id: credential.id });
  assert.ok((await verifyAuthenticationResponse({ ...checks, expectedChallenge: get.challenge,
    response: signed.credential, credential: registration.registrationInfo.credential })).verified);
  assert.equal(prompts, 3);
  await auth.frame.send({ action: 'confirm', id: credential.id });
  assert.equal(auth.port.messages.length, 2, 'a finished operation cannot be replayed');
  assert.equal(pings, 0);
  assert.equal(signed.credential.response.userHandle, 'YQ');
  assert.deepEqual((await storage.loadVaultCache()).records, stored.records);

  for (const [key, data] of Object.entries({ registration: credential, assertion: signed.credential })) {
    const classes = ['PublicKeyCredential', 'AuthenticatorAttestationResponse', 'AuthenticatorAssertionResponse'];
    const original = classes.map(name => globalThis[name]);
    try {
      for (const name of classes) globalThis[name] = class {};
      const result = publicCredential(data);
      assert.ok(result instanceof PublicKeyCredential);
      assert.ok(result.rawId instanceof ArrayBuffer);
      assert.equal(Buffer.from(result.rawId).toString('base64url'), credential.id);
      assert.deepEqual(result.toJSON(), data);
      assert.deepEqual(result.getClientExtensionResults(), data.clientExtensionResults);
      const r = result.response;
      assert.ok(r.clientDataJSON instanceof ArrayBuffer);
      if (key === 'registration') {
        assert.ok(r instanceof AuthenticatorAttestationResponse);
        assert.ok(r.attestationObject instanceof ArrayBuffer);
        assert.equal(r.getPublicKeyAlgorithm(), -7);
        assert.ok(r.getPublicKey() instanceof ArrayBuffer);
        assert.deepEqual(r.getTransports(), ['internal']);
        assert.equal(Buffer.from(r.getAuthenticatorData()).readUInt32BE(33), 0);
      } else {
        assert.ok(r instanceof AuthenticatorAssertionResponse);
        for (const value of [r.signature, r.authenticatorData, r.userHandle]) assert.ok(value instanceof ArrayBuffer);
      }
    } finally { classes.forEach((name, i) => { globalThis[name] = original[i]; }); }
  }

  for (const action of ['browser', 'cancel']) {
    const { port, frame } = await start('get', get);
    await frame.send({ action });
    assert.ok(port.closed && frame.closed);
    assert.deepEqual(port.messages.at(-1), action === 'browser' ? { fallback: true } : { error: 'NotAllowedError' });
  }
  await bg.handleMessage({ action: 'hirz:lockVault' });
  const noMatch = await start('get', { ...get, allowCredentials: ['Yg'] });
  assert.deepEqual(await noMatch.confirm({ action: 'unlock' }), { fallback: true });
  await bg.handleMessage({ action: 'hirz:lockVault' });
  for (const action of ['browser', 'cancel', 'disconnect']) {
    let release;
    deferHello = new Promise(resolve => { release = resolve; });
    const inFlight = await start('get', get);
    const pending = inFlight.confirm({ action: 'unlock' });
    await new Promise(resolve => setImmediate(resolve));
    const count = prompts;
    const other = await start('get', get);
    assert.ok((await other.confirm({ action: 'unlock' })).passwordRequired);
    assert.equal(prompts, count);
    await other.frame.send({ action: 'cancel' });
    if (action === 'disconnect') inFlight.port.onDisconnect.emit();
    else await inFlight.frame.send({ action });
    if (action === 'browser') assert.deepEqual(inFlight.port.messages.at(-1), { fallback: true });
    release();
    deferHello = null;
    await pending;
    assert.equal(bg.isUnlocked(), false);
  }
  const single = await start('get', get);
  assert.equal((await single.confirm({ action: 'unlock' })).credential.id, credential.id);
  const second = await (await start('create', create)).confirm();
  await bg.handleMessage({ action: 'hirz:lockVault' });
  const multiple = await start('get', get);
  assert.equal((await multiple.confirm({ action: 'unlock' })).prompt.accounts.length, 2);
  const count = prompts;
  assert.equal((await multiple.confirm({ id: second.credential.id })).credential.id, second.credential.id);
  assert.equal(prompts, count);
  await storage.saveVaultCache(stored);
  await bg.handleMessage({ action: 'hirz:lockVault' });
  canceled = true;
  const locked = await start('get', get);
  assert.equal((await locked.confirm()).passwordRequired, true);
  assert.equal((await locked.confirm({ password: 'incorrect password fixture' })).wrongPassword, true);
  assert.equal((await locked.confirm({ password: masterPassword })).credential.id, credential.id);
  assert.equal(bridges, 0);

  const bytes = sessions.getSession().openRecord(row.id, JSON.stringify(row.envelope));
  const item = JSON.parse(new TextDecoder().decode(bytes));
  bytes.fill(0);
  item.trashed = true;
  row.envelope = JSON.parse(sessions.getSession().sealRecord(row.id, 2, encoder.encode(JSON.stringify(item))));
  await storage.saveVaultCache({ ...stored, outbox: [] });
  assert.deepEqual((await start('get', get)).result, { fallback: true });
  assert.ok((await (await start('create', excluded)).confirm({ password: masterPassword })).credential);
  await bg.handleMessage({ action: 'hirz:setPreferences', language: 'en', theme: 'system', passkeysEnabled: false });
  assert.deepEqual((await start('create', create)).result, { fallback: true });
});


test('bundled MAIN script accepts one private channel, preserves native calls, aborts and cleans up', async () => {
  const source = await readFile(new URL('dist-extension/passkey-main.js', ROOT), 'utf8');
  const listeners = new Map();
  const calls = [];
  const requests = [];
  const credentials = Object.fromEntries(['create', 'get'].map(method => [method, options => {
    calls.push({ method, options });
    return Promise.resolve('native');
  }]));
  const window = {
    isSecureContext: true, PublicKeyCredential: class {},
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
  };
  window.top = window;
  const context = { window, navigator: { credentials }, location: { origin }, crypto, DOMException, AbortSignal,
    ArrayBuffer, Uint8Array, btoa, setTimeout, clearTimeout };
  const keys = Object.keys(context);
  runInNewContext(source, context);
  assert.deepEqual(Object.keys(context), keys);
  const token = crypto.randomUUID();
  const channel = { postMessage: data => requests.push(data) };
  const event = { isTrusted: true, source: window, origin, ports: [channel],
    data: { kind: 'hirz:channel', token }, stopImmediatePropagation() {} };
  for (const patch of [{ source: {} }, { origin: 'https://evil.test' }, { isTrusted: false }, { ports: [] }]) {
    listeners.get('message')({ ...event, ...patch });
    assert.equal(channel.onmessage, undefined);
  }
  listeners.get('message')(event);
  assert.ok(!listeners.has('message'));
  const receive = data => channel.onmessage({ data: { token, ...data } });
  const publicKey = { challenge: new Uint8Array([0, 1, 2, 3]).subarray(1, 3), rpId: 'example.org' };
  receive({ enabled: false });
  assert.equal(await credentials.get({ publicKey }), 'native');
  receive({ enabled: true });
  for (const args of [{ password: true }, { publicKey, mediation: 'conditional' },
    { publicKey, mediation: 'silent' }, { publicKey: { ...publicKey, extensions: { prf: {} } } }]) {
    assert.equal(await credentials.get(args), 'native');
    assert.equal(calls.at(-1).options, args);
  }
  assert.equal(requests.length, 0);
  for (const method of ['get', 'create']) {
    const args = { publicKey: { ...publicKey, rp: { name: 'Example' }, pubKeyCredParams: [],
      user: { id: new Uint8Array([1]), name: 'test', displayName: 'Test' } } };
    const pending = credentials[method](args);
    await Promise.resolve();
    const req = requests.at(-1);
    assert.equal(req.token, token);
    assert.equal(req.options.challenge, 'AQI');
    assert.equal(req.method, method);
    receive({ token: 'forged', id: req.id, error: 'SecurityError' });
    receive({ id: req.id, fallback: true });
    assert.equal(await pending, 'native');
    assert.equal(calls.at(-1).options, args);
    assert.equal(calls.at(-1).method, method);
  }
  const abort = new AbortController();
  const pending = credentials.get({ publicKey, signal: abort.signal });
  await Promise.resolve();
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(requests.at(-1).cancel, true);
  const count = requests.length;
  await assert.rejects(credentials.get({ publicKey, signal: abort.signal }), { name: 'AbortError' });
  assert.equal(requests.length, count);
  await assert.rejects(credentials.get({ publicKey: { ...publicKey, timeout: 5 } }), {
    name: 'NotAllowedError', message: 'The operation either timed out or was not allowed.',
  });
  const last = requests.length;
  listeners.get('pagehide')();
  assert.equal(requests.length, last);
});

test('isolated bridge exposes only final results, uses a closed root and bounds runtime port lifetime', async () => {
  const source = await readFile(new URL('dist-extension/passkey-bridge.js', ROOT), 'utf8');
  let init;
  let port;
  let updates;
  const replies = [];
  const channel = { postMessage: message => replies.push(message) };
  const window = { isSecureContext: true, addEventListener() {},
    postMessage(message, target, ports) { init = { message, target, ports }; } };
  window.top = window;
  const chrome = { runtime: { connect: ({ name }) => (port = fakePort(name, sender)) },
    storage: { local: { get: async () => ({}) }, onChanged: { addListener(fn) { updates = fn; } } } };
  runInNewContext(source, { window, chrome, location: { origin }, document: { visibilityState: 'visible' },
    MessageChannel: class { port1 = channel; port2 = {}; }, crypto, setTimeout, clearTimeout, clearInterval });
  await new Promise(resolve => setImmediate(resolve));
  const { token } = init.message;
  assert.equal(init.target, origin);
  assert.equal(init.ports.length, 1);
  assert.equal(replies[0].enabled, true);
  const invoke = patch => channel.onmessage({ data: { id: 'one', token, method: 'get', options: {}, ...patch } });
  invoke({ token: 'invalid' });
  assert.equal(port, undefined);
  invoke({ action: 'confirm', password: 'untrusted' });
  assert.equal(port.name, 'hirz:passkey');
  assert.deepEqual(port.messages, [{ method: 'get', options: {} }]);
  invoke({ cancel: true });
  assert.ok(port.closed);
  invoke({});
  updates({ 'hirz:prefs': { newValue: { passkeysEnabled: false } } }, 'local');
  assert.equal(replies.at(-1).fallback, true);
  assert.ok(port.closed);
  const bridge = await readFile(new URL('extension/src/content/passkey-bridge.js', ROOT), 'utf8');
  assert.match(bridge, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.doesNotMatch(bridge, /masterPassword|sealedKey|prfSecret|unlock-bridge/);
});

test('runtime state reads retry once, invalidated contexts and biometric actions never retry', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  let calls = 0;
  globalThis.chrome = { runtime: { id: 'fixture', async sendMessage() {
    calls++;
    if (calls === 1) throw new Error('Receiving end does not exist');
    return { ok: true };
  } } };
  assert.ok((await sendRuntimeMessage('hirz:getMatchesForTab')).ok);
  assert.equal(calls, 2);
  calls = 0;
  assert.equal((await sendRuntimeMessage('hirz:unlockBiometricInline')).ok, false);
  assert.equal(calls, 1);
  chrome.runtime.sendMessage = async () => { calls++; throw new Error('Extension context invalidated.'); };
  assert.ok((await sendRuntimeMessage('hirz:getContentConfig')).invalidated);
  assert.equal(calls, 2);
  assert.match(translate('ar', 'content.contextInvalid'), /\p{Script=Arabic}/u);
});

test('bundled passkey prompt waits for visible focus and auto-unlocks once per request', async () => {
  const source = await readFile(new URL('dist-extension/passkey.js', ROOT), 'utf8');
  function setup(create, hello = true) {
    const port = fakePort('fixture', sender);
    const callbacks = [];
    const node = () => ({
      children: [], listeners: {}, dataset: {}, focus() {}, setAttribute() {}, toggleAttribute() {},
      querySelector: () => node(),
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      get firstElementChild() { return this.children[0]; },
      addEventListener(name, handler) { this.listeners[name] = handler; },
      removeEventListener(name) { delete this.listeners[name]; },
      click() { this.listeners.click({ isTrusted: true }); },
    });
    const elements = new Map();
    const el = id => {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    };
    const window = node();
    const document = { ...node(), documentElement: node(), body: node(), visibilityState: 'hidden',
      hasFocus: () => document.focused, getElementById: el, querySelector: el, createElement: node };
    runInNewContext(source, { window, document, chrome: { runtime: { connect: () => port } },
      URL, location: { hash: '#fixture' }, requestAnimationFrame: callback => callbacks.push(callback) });
    const render = () => port.onMessage.emit({ prompt: { create, hello, locked: true, language: 'en',
      theme: 'light', origin, rp: 'example.org', accounts: [] } });
    const flush = () => callbacks.splice(0).forEach(fn => fn());
    const focus = () => {
      document.focused = true;
      window.listeners.focus?.();
      flush();
    };
    render();
    flush();
    assert.equal(port.messages.length, 0);
    document.visibilityState = 'visible';
    document.listeners.visibilitychange?.();
    flush();
    assert.equal(port.messages.length, 0);
    return { port, el, focus, render, flush };
  }

  for (const create of [false]) {
    for (const result of ['cancel', 'browser', 'passwordRequired', 'disconnect']) {
      const { port, el, focus, render } = setup(create);
      focus();
      focus();
      assert.deepEqual(port.messages, [{ action: 'unlock' }]);
      if (result === 'disconnect') port.onDisconnect.emit();
      else if (result === 'passwordRequired') {
        port.onMessage.emit({ passwordRequired: true });
        assert.equal(el('form').hidden, false);
        focus();
        port.onMessage.emit({ passwordRequired: true, wrongPassword: true });
      } else el(result).click();
      render();
      focus();
      assert.deepEqual(port.messages.map(x => x.action), ['unlock', ...(['browser', 'cancel'].includes(result) ? [result] : [])]);
    }
    const unavailable = setup(create, false);
    unavailable.focus();
    assert.equal(unavailable.port.messages.length, 0);
  }
  const manual = setup(false);
  manual.el('choices').children[1].click();
  manual.focus();
  assert.equal(manual.port.messages.length, 0);
  // A registration waits for a click. After it one unlock saves, and the window closes by itself.
  const chosen = setup(true);
  chosen.focus();
  assert.deepEqual(chosen.port.messages, []);
  chosen.el('choices').firstElementChild.click();
  assert.deepEqual(chosen.port.messages, [{ action: 'confirm' }]);
  chosen.port.onMessage.emit({ failed: true });
  assert.equal(chosen.el('status').textContent, 'Something went wrong. Try again.');
  chosen.el('choices').firstElementChild.click();
  assert.deepEqual(chosen.port.messages, [{ action: 'confirm' }, { action: 'confirm' }]);
  const registration = setup(true);
  registration.focus();
  registration.port.onMessage.emit({ prompt: { create: true, hello: false, locked: false,
    origin, rp: 'example.org', language: 'en', theme: 'light', accounts: [] } });
  registration.focus();
  assert.deepEqual(registration.port.messages, []);
  registration.el('choices').firstElementChild.click();
  assert.deepEqual(registration.port.messages.at(-1), { action: 'confirm' });
});

test('native ports close after ping, timeout or manual lock and ignore late messages', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const ports = [];
  globalThis.chrome = { runtime: { connectNative(name) {
    const port = fakePort(name);
    ports.push(port);
    return port;
  } } };
  const { header } = makeFakeCipherFixture();
  const storage = {
    loadVaultCache: async () => ({ header, biometric: { provider: 'native', vaultId: header.vaultId } }),
    loadPrefs: async () => ({ language: 'en', autoLockMinutes: 5 }),
  };
  const bg = createBackgroundController({ storage, getFirebase: () => null, pingTimeout: 50 });
  const probe = bg.handleMessage({ action: 'hirz:probeNativeBiometric' });
  const first = ports.at(-1);
  assert.equal(first.name, 'app.hirz.vault');
  assert.deepEqual(first.messages, [{ action: 'ping' }]);
  first.onMessage.emit({ ok: true, available: true });
  assert.ok((await probe).available);
  assert.ok(first.closed);
  assert.equal((await bg.handleMessage({ action: 'hirz:probeNativeBiometric' })).available, false);
  assert.ok(ports.at(-1).closed);
  const unlock = bg.handleMessage({ action: 'hirz:unlockBiometricInline' });
  await new Promise(resolve => setImmediate(resolve));
  const last = ports.at(-1);
  assert.equal(last.messages[0].action, 'unlock');
  await bg.handleMessage({ action: 'hirz:lockVault' });
  assert.equal((await unlock).errorKey, 'passkey.canceled');
  assert.ok(last.closed);
  last.onMessage.emit({ ok: true, secret: 'ignored' });
  assert.equal(bg.isUnlocked(), false);
});

