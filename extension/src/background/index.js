import { dispatchCommand, installMenus } from './commands.js';
import { passkeyPorts } from './passkey-ports.js';
import { credentialFeedback, isRevokedSession, secondStepFeedback } from '../../../web/src/auth-feedback.js';
import { appendPasswordHistory } from '../../../web/src/crypto/password-history.js';
import { isWeakPassword } from '../../../web/src/crypto/password-strength.js';
import { VaultUiError } from '../../../web/src/errors.js';
import { sameEnvelope, sameHeader } from '../../../web/src/storage/vault-store.js';
import { parseTotp } from '../../../web/src/totp.js';
import { errorType } from '../popup/biometric.js';
import { translate } from '../popup/i18n.js';
import { firebaseOptions, googleClientId, useEmulators } from '../core/config.js';
import * as appVault from '../core/app-vault.js';
import { createSharedStore } from '../core/shared-store.js';
import { pack, unpack } from '../app/bytes.js';
import {
  ALLOWED_SECRET_FIELDS,
  generateNewRecordId,
  generatePasswordValue,
  lockSession,
  mapCryptoErrorKey,
  openName,
  openAvatarPhoto,
  openRecordFavicon,
  openRecordField,
  openRecordForEdit,
  openRecordForUpdate,
  openRecordFull,
  openRecordSummary,
  openRecordTotpCode,
  sealPasswordRecord,
  unlockSession,
  unlockSessionWithPasskey,
  wrapPasskey,
} from '../core/crypto.js';
import { findMatchingItems, matchPageUrl, parseMatchUrl } from '../core/domain-match.js';
import { createExtensionFirebase } from '../core/firebase-sync.js';
import { createSessionManager } from '../core/session-manager.js';
import {
  ALLOWED_AUTO_LOCK_MINUTES,
  clearBiometricEnrollment,
  clearVaultCache,
  loadPrefs,
  loadVaultCache,
  saveBiometricEnrollment,
  savePrefs,
  saveVaultCache,
} from '../core/storage.js';

export const CLIPBOARD_CLEAR_ALARM = 'hirz-clipboard-clear';
export const NATIVE_HOST_NAME = 'app.hirz.vault';
const NATIVE_AVAILABILITY_TTL_MS = 5 * 60_000;
const NATIVE_NEGATIVE_TTL_MS = 3000;
const PENDING_SAVE_TTL_MS = 120_000;

const CONTENT_ALLOWED_ACTIONS = new Set([
  'hirz:getContentConfig',
  'hirz:generatePassword',
  'hirz:getMatchesForTab',
  'hirz:getFillCredentials',
  'hirz:unlockInline',
  'hirz:unlockBiometricInline',
  'hirz:requestUnlockAndFill',
  'hirz:reportCapturedCredentials',
  'hirz:getPendingSave',
  'hirz:confirmPendingSave',
  'hirz:dismissPendingSave',
]);

function isNewerCursor(next, saved) {
  if (!next) return false;
  if (!saved) return true;
  return next.seconds > saved.seconds ||
    (next.seconds === saved.seconds && next.nanoseconds > saved.nanoseconds);
}

function mapErrorKey(error, fallback = 'error.generic') {
  if (error instanceof VaultUiError) return error.key;
  if (credentialFeedback(error?.code) || error?.code === 'auth/invalid-email') {
    return 'error.syncCredentials';
  }
  if (isRevokedSession(error?.code)) return 'access.required';
  if (error?.code === 'permission-denied') return 'access.pending';
  if (error?.code === 'auth/network-request-failed' || error?.code === 'unavailable') {
    return 'error.syncOffline';
  }
  if (error?.name === 'QuotaExceededError') return 'error.quota';
  return mapCryptoErrorKey(error, fallback);
}

/** The id of a vault in use that is not the first cloud vault of its account (web/src/sync/place.js). */
const furtherId = cache => cache?.further ? cache.header.vaultId : undefined;

/** Rules that do not know further cloud vaults refuse one. That says nothing about the access of the account. */
const vaultRefusal = (error, cache) => cache?.further && error?.code === 'permission-denied' ? new VaultUiError('error.sync') : error;

function createDefaultFirebaseGetter() {
  let instance = null;
  return () => {
    if (!instance) instance = createExtensionFirebase();
    return instance;
  };
}

function defaultAlarmsApi() {
  return globalThis.chrome?.alarms;
}

function defaultTabsApi() {
  return globalThis.chrome?.tabs;
}

async function writeClipboardOffscreen(code = '', valid = () => true) {
  const runtime = globalThis.chrome?.runtime;
  const offscreen = globalThis.chrome?.offscreen;
  if (!offscreen?.createDocument || !runtime?.sendMessage) {
    return false;
  }

  let hasDoc = false;
  try {
    if (typeof runtime.getContexts === 'function') {
      const contexts = await runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [runtime.getURL('offscreen.html')],
      });
      hasDoc = contexts.length > 0;
    } else if (typeof offscreen.hasDocument === 'function') {
      hasDoc = await offscreen.hasDocument();
    }
  } catch {
    hasDoc = false;
  }

  if (!hasDoc) {
    await offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: 'Copy verification codes and clear copied secrets after timeout',
    });
  }

  try {
    if (!valid()) return false;
    const result = await runtime.sendMessage({ action: 'hirz:writeClipboardOffscreen', code });
    return result?.ok && result.written;
  } finally {
    await offscreen.closeDocument?.().catch(() => {});
  }
}

function randomOAuthToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export async function launchGoogleOAuthIdToken({
  clientId = googleClientId,
  identity = globalThis.chrome?.identity,
} = {}) {
  if (!clientId) {
    throw new VaultUiError('access.googleMissingConfig');
  }
  if (!identity?.launchWebAuthFlow || !identity?.getRedirectURL) {
    throw new VaultUiError('access.googleFailed');
  }

  const redirectUri = identity.getRedirectURL('oauth2');
  const state = randomOAuthToken();
  const nonce = randomOAuthToken();
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'id_token');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('prompt', 'select_account');

  let responseUrl;
  try {
    responseUrl = await identity.launchWebAuthFlow({
      url: authUrl.toString(),
      interactive: true,
    });
  } catch (error) {
    const message = String(error?.message ?? '').toLowerCase();
    if (message.includes('cancel') || message.includes('closed') || message.includes('did not approve')) {
      throw new VaultUiError('access.googleCanceled');
    }
    throw new VaultUiError('access.googleFailed');
  }

  if (!responseUrl) {
    throw new VaultUiError('access.googleCanceled');
  }

  const hash = new URL(responseUrl).hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  if (params.get('error') === 'access_denied') {
    throw new VaultUiError('access.googleCanceled');
  }
  if (params.get('error') || params.get('state') !== state) {
    throw new VaultUiError('access.googleFailed');
  }

  const idToken = params.get('id_token') ?? '';
  if (!JWT_RE.test(idToken)) {
    throw new VaultUiError('access.googleFailed');
  }
  return idToken;
}

function buildContentStrings(lang) {
  return {
    autofillLabel: translate(lang, 'content.autofillLabel'),
    lockedPrompt: translate(lang, 'content.lockedPrompt'),
    unlockBiometric: translate(lang, 'content.unlockBiometric'),
    masterPlaceholder: translate(lang, 'content.masterPlaceholder'),
    showPassword: translate(lang, 'action.show'),
    hidePassword: translate(lang, 'action.hide'),
    unlockBtn: translate(lang, 'content.unlockBtn'),
    unlocking: translate(lang, 'content.unlocking'),
    wrongMaster: translate(lang, 'content.wrongMaster'),
    biometricFailed: translate(lang, 'passkey.failed'),
    biometricCanceled: translate(lang, 'passkey.canceled'),
    biometricCanceledFallback: translate(lang, 'content.biometricCanceledFallback'),
    biometricFailedFallback: translate(lang, 'content.biometricFailedFallback'),
    biometricBusy: translate(lang, 'passkey.windowsBusy'),
    biometricTimeout: translate(lang, 'passkey.timeout'),
    nativeUnavailableFallback: translate(lang, 'content.nativeUnavailableFallback'),
    noMatches: translate(lang, 'content.noMatches'),
    saveTitle: translate(lang, 'content.saveTitle'),
    updateTitle: translate(lang, 'content.updateTitle'),
    saveBtn: translate(lang, 'content.saveBtn'),
    updateBtn: translate(lang, 'content.updateBtn'),
    dismissBtn: translate(lang, 'content.dismissBtn'),
  };
}

function normalizeWebsiteInput(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  const parsed = parseMatchUrl(trimmed, { allowBareDomain: true });
  if (!parsed) {
    throw new VaultUiError('editor.invalidWebsite');
  }
  return parsed.href;
}

// What the pages may ask of the open vault. Creating, opening and closing one goes through the session manager.
const VAULT_CALLS = new Set(['reseed', 'nativeSiteKey', 'createSitePasskey', 'signSitePasskey', 'open', 'detail', 'sharedField',
  'customFieldValue', 'historyPassword', 'openAttachmentChunk', 'field', 'totpPeriod', 'totp', 'sealName', 'openName', 'summary', 'list',
  'search', 'exportRecordsForEmergency', 'hibpPrefixes', 'hibpMatch', 'health', 'seal', 'remove', 'id', 'generate', 'backup', 'importItems']);

export function createBackgroundController({
  getFirebase = createDefaultFirebaseGetter(),
  storage: vaultStorage = {
    loadVaultCache,
    saveVaultCache,
    clearVaultCache,
    saveBiometricEnrollment,
    clearBiometricEnrollment,
    loadPrefs,
    savePrefs,
  },
  sessionManager = createSessionManager(),
  cryptoOps = {
    openRecordSummary,
    openAvatarPhoto,
    openRecordFavicon,
    openRecordField,
    openRecordFull,
    openRecordForEdit,
    openRecordForUpdate,
    openRecordTotpCode,
    sealPasswordRecord,
    generateNewRecordId,
    generatePasswordValue,
    wrapPasskey,
    unlockSession,
    lockSession,
  },
  launchGoogleAuth = () => launchGoogleOAuthIdToken(),
  launchBiometricBridge = null,
  sendNative = null,
  pingTimeout = 3000,
  unlockTimeout = 30000,
  alarms = defaultAlarmsApi(),
  tabs = defaultTabsApi(),
  clearClipboard = writeClipboardOffscreen,
  copyCode = writeClipboardOffscreen,
  now = () => Date.now(),
  appVault = null,
} = {}) {
  let prefsReadyPromise = null;
  let review = null;
  let nativeAvailabilityCache = null;
  let nativeAvailabilityInFlight = null;
  let inlineBiometricInFlight = null;
  let clipboardDirty = false;
  let clipboardTimer;
  let googleWaiting = null;
  let itemDraft = null; // What was typed into an item when the popup closed. Only in memory, and only while the vault is open.
  sessionManager.onLock?.(() => { itemDraft = null; });
  const pendingSavesByTab = new Map();
  const pendingFillByTab = new Map();
  const pendingBiometricBridges = new Map();

  let nativePrompt = null;
  let lockEpoch = 0;

  function ownsCache(fb, user, cache) {
    return Boolean(user?.uid && cache?.account?.uid === user.uid &&
      cache.account.cloud === fb.identity(user));
  }

  // Keep a blocked snapshot out of every normal unlock path, including inline fills and passkeys.
  const storage = {
    ...vaultStorage,
    async loadVaultCache() {
      const cache = await vaultStorage.loadVaultCache();
      if (cache?.recoveryOnly) return null;
      if (cache?.outbox?.length) {
        const fb = getFirebase();
        if (!ownsCache(fb, await fb.waitForAuthReady(), cache)) return null;
      }
      return cache;
    },
  };

  function snapshotKey(cache) {
    return JSON.stringify([cache.account.uid, cache.account.cloud, cache.header, cache.outbox, cache.recoveryOnly]);
  }

  // A confirmation is valid only for this owner, header, action and exact set of encrypted edits.
  function pendingReview(cache, mode) {
    const key = snapshotKey(cache);
    if (review?.key !== key || review.mode !== mode) {
      review = { key, mode, token: crypto.randomUUID(), exported: false };
    }
    return { mode, token: review.token, count: cache.outbox.length,
      locked: !sameHeader(cache.header, sessionManager.getUnlockedHeader()) };
  }

  async function lockForTransition(reason) {
    lockEpoch++;
    nativePrompt?.abort();
    clearPendingSave();
    await sessionManager.lock(reason);
  }

  async function removeNativeEnrollment(cache) {
    if (cache?.biometric?.provider === 'native' && cache.header?.vaultId) {
      await callNativeHost({ action: 'remove', vaultId: cache.header.vaultId }).catch(() => {});
    }
  }

  /** A page can open another vault while this one syncs. What the cloud says about this one must not lock the other. */
  function otherVaultOpen(cache) {
    const open = sessionManager.getUnlockedHeader();
    return Boolean(open && cache?.header && open.vaultId !== cache.header.vaultId);
  }

  async function isolatePending(cache) {
    if (!otherVaultOpen(cache)) await lockForTransition('header_rotated');
    if (!cache.recoveryOnly) {
      await storage.saveVaultCache({ ...cache, recoveryOnly: true, biometric: null });
      await removeNativeEnrollment(cache);
    }
    throw new VaultUiError('error.pendingRebuild');
  }

  async function requireOwner(fb, user, cache) {
    if (!cache?.outbox?.length || ownsCache(fb, user, cache)) return;
    review = null;
    await lockForTransition('account_changed');
    if (user) await fb.signOut(user);
    throw new VaultUiError('error.pendingOwner');
  }

  function guardSession(session) {
    const epoch = lockEpoch;
    return () => epoch === lockEpoch && sessionManager.isUnlocked() && sessionManager.getSession() === session;
  }

  // A short-lived port lets us close the native connection on timeout or dismissal.
  async function boundedNative(payload, timeout, signal) {
    let port;
    let timer;
    let cancel;
    try {
      return await new Promise(resolve => {
        cancel = () => resolve({ ok: false, errorKey: 'passkey.canceled' });
        if (signal?.aborted) return cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => resolve(payload.action === 'ping' ? null :
          { ok: false, errorKey: 'passkey.timeout' }), timeout);
        if (sendNative || !globalThis.chrome?.runtime?.connectNative) {
          callNativeHost(payload).then(resolve, () => resolve(null));
          return;
        }
        port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
        port.onMessage.addListener(resolve);
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          resolve(null);
        });
        port.postMessage(payload);
      });
    } catch { return null; }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      port?.disconnect();
    }
  }

  async function nativeConsent(payload, signal) {
    if (nativePrompt) return { ok: false, errorKey: 'passkey.windowsBusy' };
    const controller = new AbortController();
    nativePrompt = controller;
    try {
      const result = await boundedNative(payload,
        unlockTimeout, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
      if (!result || result.errorKey === 'passkey.windowsUnavailable') {
        nativeAvailabilityCache = { available: false, checkedAt: now() };
        return { ok: false, errorKey: 'passkey.failed', nativeUnavailable: true,
          errorType: errorType({ key: result?.errorKey, name: 'NoAnswerFromWindowsApp' }) };
      }
      if (result.ok && (payload.action === 'enroll' || (typeof result.secret === 'string' && result.secret))) {
        nativeAvailabilityCache = { available: true, checkedAt: now() };
        return result;
      }
      const key = result.errorKey === 'passkey.windowsCanceled' ? 'passkey.canceled' : result.errorKey;
      return { ok: false, errorType: errorType({ key: result.errorKey }),
        errorKey: ['passkey.canceled', 'passkey.windowsBusy', 'passkey.timeout'].includes(key) ? key : 'passkey.failed' };
    } finally { nativePrompt = null; }
  }

  function nativeUnlock(vaultId, prefs, signal) {
    return nativeConsent({ action: 'unlock', vaultId, arabic: prefs.language === 'ar' }, signal);
  }

  async function callNativeHost(payload) {
    if (typeof sendNative === 'function') {
      return sendNative(payload);
    }
    const sendNativeMessage = globalThis.chrome?.runtime?.sendNativeMessage;
    if (typeof sendNativeMessage !== 'function') {
      return null;
    }
    try {
      return await sendNativeMessage(NATIVE_HOST_NAME, payload);
    } catch {
      return null;
    }
  }

  async function checkNativeAvailability({ force = false, explicit = false } = {}) {
    const currentNow = now();
    if (
      !force &&
      nativeAvailabilityCache &&
      currentNow - nativeAvailabilityCache.checkedAt <
        (nativeAvailabilityCache.available ? NATIVE_AVAILABILITY_TTL_MS : NATIVE_NEGATIVE_TTL_MS) &&
      (nativeAvailabilityCache.available || !explicit)
    ) {
      return nativeAvailabilityCache.available;
    }
    if (nativeAvailabilityInFlight) {
      return nativeAvailabilityInFlight;
    }
    nativeAvailabilityInFlight = (async () => {
      const previous = nativeAvailabilityCache;
      let res = await boundedNative({ action: 'ping' }, pingTimeout);
      // A cold explicit read gets one recovery probe. A cached failure already used its retry.
      if (explicit && !previous && !res?.available && !nativeAvailabilityCache) {
        res = await boundedNative({ action: 'ping' }, pingTimeout);
      }
      if (previous !== nativeAvailabilityCache) return Boolean(nativeAvailabilityCache?.available);
      const available = Boolean(res?.ok && res?.available);
      nativeAvailabilityCache = { available, checkedAt: now() };
      return available;
    })();
    try {
      return await nativeAvailabilityInFlight;
    } finally {
      nativeAvailabilityInFlight = null;
    }
  }

  function randomBase64Url(byteLength = 32) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    bytes.fill(0);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  function clearPendingSave(tabId) {
    if (tabId === undefined) {
      pendingSavesByTab.clear();
      pendingFillByTab.clear();
      return;
    }
    pendingSavesByTab.delete(tabId);
    pendingFillByTab.delete(tabId);
  }

  function pruneExpiredPendingSaves() {
    const currentNow = now();
    for (const [tabId, entry] of pendingSavesByTab.entries()) {
      if (!entry || entry.expiresAt <= currentNow) {
        pendingSavesByTab.delete(tabId);
      }
    }
    for (const [tabId, entry] of pendingFillByTab.entries()) {
      if (!entry || entry.expiresAt <= currentNow) {
        pendingFillByTab.delete(tabId);
      }
    }
  }

  function setPendingFill(tabId, rawUrl) {
    const parsedPage = parseMatchUrl(rawUrl);
    if (tabId === undefined || tabId === null || !parsedPage) return false;
    pruneExpiredPendingSaves();
    pendingFillByTab.set(tabId, {
      tabId,
      origin: parsedPage.origin,
      expiresAt: now() + PENDING_SAVE_TTL_MS,
    });
    return true;
  }

  async function clearClipboardIfDirty() {
    if (alarms?.clear) {
      await alarms.clear(CLIPBOARD_CLEAR_ALARM).catch(() => {});
    }
    if (!clipboardDirty) return false;
    clipboardDirty = false;
    return clearClipboard().catch(() => false);
  }

  async function ensurePrefsLoaded() {
    if (!prefsReadyPromise) {
      prefsReadyPromise = (async () => {
        const prefs = await storage.loadPrefs();
        await sessionManager.setAutoLockMinutes(prefs.autoLockMinutes);
        return prefs;
      })().catch(error => {
        prefsReadyPromise = null;
        throw error;
      });
    }
    return prefsReadyPromise;
  }

  // Serialize read-modify-write across popup controls.
  let preferenceWrite = Promise.resolve();
  function updatePreferences(patch) {
    const write = preferenceWrite.then(async () => {
      const previous = await ensurePrefsLoaded();
      const prefs = { ...previous, ...patch };
      await storage.savePrefs(prefs);
      if (patch.language && patch.language !== previous.language) {
        await installMenus(globalThis.chrome?.contextMenus, patch.language).catch(() => {});
      }
      prefsReadyPromise = Promise.resolve(prefs);
      if (patch.autoLockMinutes) await sessionManager.setAutoLockMinutes(patch.autoLockMinutes);
    });
    preferenceWrite = write.catch(() => {});
    return write;
  }

  // A sign-in that waits for the code of the account's authenticator app. It lives in memory only.
  let secondStep;

  async function finishSignIn(fb, user) {
    if (!user.emailVerified) {
      await fb.verifyEmail(user).catch(() => {});
      await fb.signOut(user).catch(() => {});
      return { ok: false, errorKey: 'access.verificationSent' };
    }
    await verifyApprovedAccess(fb, user);
    await syncVaultForUser(user);
    sessionManager.announce();
    return { ok: true, state: await buildState(user) };
  }

  async function signIn(attempt, fallback) {
    secondStep = undefined;
    try {
      const fb = getFirebase();
      try {
        const { user } = await attempt(fb);
        return await finishSignIn(fb, user);
      } catch (error) {
        const finish = fb.secondStep?.(error);
        if (!finish) throw error;
        secondStep = { finish, fallback };
        return { ok: false, needsCode: true };
      }
    } catch (error) {
      return { ok: false, errorKey: mapErrorKey(error, fallback) };
    }
  }

  async function buildState(userOverride, recoveryMode = 'rebuild') {
    const prefs = await ensurePrefsLoaded();
    let user = userOverride;
    if (user === undefined) {
      try {
        const fb = getFirebase();
        user = await fb.waitForAuthReady();
      } catch {
        user = null;
      }
    }
    const raw = await vaultStorage.loadVaultCache();
    const foreign = raw?.outbox?.length && !ownsCache(getFirebase(), user, raw);
    const cache = foreign || raw?.recoveryOnly ? null : raw;
    if (foreign && sessionManager.isUnlocked()) await lockForTransition('account_changed');
    const sessionStatus = sessionManager.getStatus();
    const biometricEnabled = Boolean(
      cache?.biometric && cache?.header && cache.biometric.vaultId === cache.header.vaultId,
    );
    const biometricProvider = biometricEnabled ? (cache.biometric.provider || 'webauthn') : null;
    const nativeBiometricReady = biometricEnabled && biometricProvider === 'native' && !sessionStatus.unlocked
      ? await checkNativeAvailability()
      : false;
    return {
      signedIn: Boolean(user),
      needsCode: !user && Boolean(secondStep),
      ...(raw?.recoveryOnly && !foreign && { pending: pendingReview(raw, recoveryMode) }),
      email: user?.email ?? cache?.account?.email ?? '',
      uid: user?.uid ?? cache?.account?.uid ?? '',
      hasCachedVault: Boolean(cache?.header),
      vaultId: cache?.header?.vaultId ?? null,
      vaultName: sessionStatus.vaultName,
      recordCount: sessionStatus.unlocked ? (cache?.records?.length ?? 0) : null,
      biometricEnabled,
      biometricProvider,
      nativeBiometricReady,
      lastSyncAt: cache?.account?.lastSyncAt ?? 0,
      unlocked: sessionStatus.unlocked,
      lockReason: sessionStatus.lockReason,
      autoLockMinutes: prefs.autoLockMinutes,
      language: prefs.language,
      theme: prefs.theme,
      autoCopyTotp: prefs.autoCopyTotp !== false,
      passkeysEnabled: prefs.passkeysEnabled !== false,
    };
  }

  // Keep the encrypted local row authoritative until the exact submitted envelope is acknowledged.
  function receiveFrame(rows, pending, frame) {
    const { id, envelope, updatedAt } = frame;
    const local = rows.get(id);
    const op = pending.get(id);
    const remote = { envelope, ...(updatedAt && { updatedAt }) };
    if (op && !sameEnvelope(envelope, op.envelope)) {
      if (!sameEnvelope(envelope, op.parent) &&
          envelope.revision >= (local.conflict?.envelope.revision ?? op.parent?.revision ?? 0)) {
        rows.set(id, { ...local, conflict: remote });
      }
      return;
    }
    if (!op && local && envelope.revision < local.envelope.revision) return;
    pending.delete(id);
    rows.set(id, { id, ...remote });
  }

  async function flushOutbox(fb, user, cache, onlyId) {
    const rows = new Map(cache.records.map(row => [row.id, row]));
    const pending = new Map(cache.outbox.map(op => [op.id, op]));
    if (pending.size !== cache.outbox.length) throw new VaultUiError('error.localSyncFormat');
    const snapshot = () => ({ ...cache, records: [...rows.values()], outbox: [...pending.values()] });

    let repaired = false;
    for (const op of pending.values()) {
      if (onlyId && op.id !== onlyId) continue;
      const row = rows.get(op.id);
      if (!sameEnvelope(row?.envelope, op.envelope)) throw new VaultUiError('error.localSyncFormat');

      // Older versions coalesced edits but advanced the authenticated revision each time.
      const revision = (op.parent?.revision ?? 0) + 1;
      if (op.revision !== revision) {
        const session = sessionManager.getSession();
        const data = cryptoOps.openRecordFull(session, op.id, op.envelope);
        const envelope = cryptoOps.sealPasswordRecord(session, op.id, revision, data);
        pending.set(op.id, { ...op, revision, envelope });
        rows.set(op.id, { ...row, envelope });
        repaired = true;
      }
    }
    // Persist new nonces before network I/O so lost responses can be retried verbatim.
    if (repaired) await storage.saveVaultCache(snapshot());

    let received = false;
    try {
      for (const op of pending.values()) {
        if (onlyId && op.id !== onlyId) continue;
        const frame = await fb.write(user.uid, cache.header, op, furtherId(cache));
        if (frame?.id !== op.id || !frame.envelope) throw new VaultUiError('error.sync');
        receiveFrame(rows, pending, frame);
        received = true;
      }
    } catch (error) {
      // A failed write must not undo an earlier acknowledgement or conflict in this batch.
      if (received) await storage.saveVaultCache(snapshot());
      if (error.key === 'error.cloudMismatch') {
        // Another device deleted this cloud vault. What is here stays, and a page of the app says what became of it.
        if (cache.further && !(await fb.getVault(user.uid, furtherId(cache))).header) throw new VaultUiError('error.noCloudVault');
        await isolatePending(snapshot());
      }
      throw error;
    }

    const next = snapshot();
    if (onlyId && !next.outbox.length) next.account = { ...cache.account, lastSyncAt: now() };
    return storage.saveVaultCache(next);
  }

  // Pull newer encrypted records before unlocking so web-app edits and deletions show up without a sign-out.
  // Offline or transient failures fall back to the local cache; revoked access clears it and is reported.
  async function refreshCacheForUnlock() {
    let user = null;
    try {
      const fb = getFirebase();
      user = await fb.waitForAuthReady();
      if (!user) return null;
      await verifyApprovedAccess(fb, user);
      await syncVaultForUser(user);
    } catch (error) {
      const cache = await storage.loadVaultCache();
      if (!cache?.header) throw error;
    }
    return storage.loadVaultCache();
  }

  async function syncVaultForUser(user, replace = false) {
    const fb = getFirebase();
    const cache = await vaultStorage.loadVaultCache();
    await requireOwner(fb, user, cache);
    if (cache?.localOnly) return { header: cache.header }; // A vault that was never in the cloud stays as it is.
    if (cache?.again) return { header: cache.header }; // A page compares it with its new cloud vault first.
    if (!cache && sessionManager.isUnlocked()) throw new VaultUiError('error.missingLocal'); // The open vault waits for its page.
    const further = ownsCache(fb, user, cache) ? furtherId(cache) : undefined;
    try {
      const { header, nameEnvelope } = await fb.getVault(user.uid, further);
      const accountIdentity = fb.identity(user);
      const isSameVault = !replace && cache?.account?.cloud === accountIdentity &&
        cache.account.uid === user.uid && sameHeader(cache.header, header);
      if (further && !header) throw new VaultUiError('error.noCloudVault');
      if (!replace && cache?.outbox?.length && (!isSameVault || cache.recoveryOnly)) {
        await isolatePending(cache);
      }

      if (!header) {
        if (!otherVaultOpen(cache)) {
          clearPendingSave();
          await sessionManager.lock('no_vault');
        }
        if (replace) await requireOwner(fb, await fb.waitForAuthReady(), cache);
        await storage.saveVaultCache({
          account: {
            uid: user.uid,
            email: user.email ?? '',
            cloud: accountIdentity,
            lastSyncAt: now(),
          },
          header: null,
          nameEnvelope: null,
          cursor: null,
          records: [],
          biometric: null,
          outbox: [],
        });
        return { header: null };
      }

      if (!isSameVault && !otherVaultOpen(cache)) {
        clearPendingSave();
        await sessionManager.checkHeaderConsistency(header);
      }

      const base = isSameVault && cache.outbox?.length ? await flushOutbox(fb, user, cache) : cache;
      const pending = new Map(isSameVault ? (base.outbox ?? []).map(op => [op.id, op]) : []);
      const rows = new Map(isSameVault ? base.records.map(row => [row.id, row]) : []);
      let cursor = isSameVault ? (base.cursor ?? null) : null;

      for await (const page of fb.pull(user.uid, cursor, further)) {
        for (const frame of page) receiveFrame(rows, pending, frame);
        const tailCursor = page.at(-1)?.updatedAt ?? null;
        if (isNewerCursor(tailCursor, cursor)) {
          cursor = tailCursor;
        }
      }

      if (cache?.outbox?.length) await requireOwner(fb, await fb.waitForAuthReady(), cache);
      await storage.saveVaultCache({
        ...((base?.based ?? cache?.based) && { based: base?.based ?? cache.based }),
        account: {
          uid: user.uid,
          email: user.email ?? '',
          cloud: accountIdentity,
          lastSyncAt: pending.size ? cache.account.lastSyncAt : now(),
        },
        header,
        nameEnvelope: nameEnvelope ?? null,
        cursor,
        records: [...rows.values()],
        biometric: isSameVault ? (cache.biometric ?? null) : null,
        outbox: [...pending.values()],
      });
      if (pending.size) throw new VaultUiError('error.syncConflict');

      return { header };
    } catch (error) {
      if (isRevokedSession(error?.code)) {
        await revokeAccess(fb, user, 'session_revoked');
        throw new VaultUiError('access.required');
      }
      throw vaultRefusal(error, cache);
    }
  }

  async function revokeAccess(fb, user, reason) {
    review = null;
    await lockForTransition(reason);
    await fb.signOut(user).catch(() => {});
    const cache = await vaultStorage.loadVaultCache();
    if (!cache?.outbox?.length || ownsCache(fb, user, cache)) await storage.clearVaultCache();
    sessionManager.announce();
  }

  async function verifyApprovedAccess(fb, user) {
    try {
      const result = await fb.access(user);
      if (!result?.approved) {
        await revokeAccess(fb, user, 'access_denied');
        throw new VaultUiError('access.pending');
      }
      return result;
    } catch (error) {
      if (isRevokedSession(error?.code)) {
        await revokeAccess(fb, user, 'session_revoked');
        throw new VaultUiError('access.required');
      }
      throw error;
    }
  }

  const OTHER_ITEM_TYPES = new Set(['note', 'card', 'contact', 'document']);

  function listActivePasswordItems(session, cache) {
    const items = [];
    for (const row of cache?.records ?? []) {
      const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
      if (!summary || summary.trashed || summary.type !== 'password') continue;
      items.push(summary);
    }
    items.sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.title.localeCompare(b.title));
    return items;
  }

  function listVaultExtras(session, cache) {
    const folders = [];
    const trash = [];
    const otherItems = [];
    const shared = []; // Only their names. They are opened and changed in the app.
    for (const row of cache?.records ?? []) {
      const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
      if (!summary) continue;
      if (summary.type === 'folder' && !summary.trashed) {
        folders.push({ id: summary.id, title: summary.title });
      } else if (OTHER_ITEM_TYPES.has(summary.type) && !summary.trashed) {
        otherItems.push(summary);
      } else if (summary.type === 'sharedItem' && !summary.trashed) {
        shared.push({ id: summary.id, type: summary.type, title: summary.title, modifiedAt: summary.modifiedAt });
      } else if ((summary.type === 'password' || OTHER_ITEM_TYPES.has(summary.type)) && summary.trashed) {
        trash.push(summary);
      }
    }
    folders.sort((a, b) => a.title.localeCompare(b.title));
    otherItems.sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.title.localeCompare(b.title));
    shared.sort((a, b) => a.title.localeCompare(b.title));
    trash.sort((a, b) => b.modifiedAt - a.modifiedAt || a.title.localeCompare(b.title));
    return { folders, trash, otherItems, shared };
  }

  function assessPasswordHealth(session, cache, id) {
    const uses = new Map();
    let target = null;
    for (const row of cache?.records ?? []) {
      const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
      if (!summary || summary.trashed || summary.type !== 'password') continue;
      let item;
      try {
        item = cryptoOps.openRecordFull(session, row.id, row.envelope);
      } catch {
        continue;
      }
      const password = typeof item.password === 'string' ? item.password : '';
      if (!password) continue;
      uses.set(password, (uses.get(password) ?? 0) + 1);
      if (row.id === id) {
        target = {
          password,
          context: [item.title, item.username, item.url],
          changedAt: Number(item.passwordChangedAt) || 0,
        };
      }
    }
    if (!target) return null;
    const maxAge = 180 * 24 * 60 * 60 * 1000;
    const { password, context, changedAt } = target;
    const result = {
      weak: isWeakPassword(password, context),
      reused: uses.get(password) > 1,
      old: changedAt > 0 && now() - changedAt > maxAge,
      unknownAge: !changedAt,
    };
    uses.clear();
    target.password = '';
    return result;
  }

  async function persistAndSyncRecord({ id, nextData, existingRow }) {
    const session = sessionManager.getSession();
    const cache = await storage.loadVaultCache();
    if (!cache?.header) {
      throw new VaultUiError('error.missingLocal');
    }
    // A page can have opened another vault meanwhile. Its key and this item belong to different vaults then.
    if (!sessionManager.isUnlocked() || sessionManager.getSession() !== session || otherVaultOpen(cache)
      || (existingRow && !cache.records?.some(row => row.id === id))) throw new VaultUiError('error.locked');

    const existingOutbox = Array.isArray(cache.outbox) ? cache.outbox : [];
    const priorQueued = existingOutbox.find(entry => entry.id === id);
    const parent = priorQueued ? priorQueued.parent : (existingRow?.envelope ?? null);
    // All unsent edits replace the same next cloud revision, including an unsynced creation.
    const revision = (parent?.revision ?? 0) + 1;
    const envelope = cryptoOps.sealPasswordRecord(session, id, revision, nextData);
    const op = { id, revision, envelope, parent };

    const nextRecords = [...(cache.records ?? [])];
    const rowIdx = nextRecords.findIndex(row => row.id === id);
    const newRow = {
      id,
      envelope,
      ...(existingRow?.updatedAt ? { updatedAt: existingRow.updatedAt } : {}),
      ...(existingRow?.conflict && { conflict: existingRow.conflict }),
    };
    if (rowIdx >= 0) nextRecords[rowIdx] = newRow;
    else nextRecords.push(newRow);

    const nextOutbox = [...existingOutbox.filter(entry => entry.id !== id), op];
    let updatedCache = await storage.saveVaultCache({
      ...cache,
      records: nextRecords,
      outbox: nextOutbox,
    });

    let synced = false;
    try {
      const fb = getFirebase();
      const user = await fb.waitForAuthReady();
      if (user && !updatedCache.localOnly && !updatedCache.again && ownsCache(fb, user, updatedCache)) {
        updatedCache = await flushOutbox(fb, user, updatedCache, id);
        synced = !updatedCache.outbox?.some(entry => entry.id === id);
        if (!synced) throw new VaultUiError('error.syncConflict');
      }
    } catch (error) {
      const mapped = mapErrorKey(vaultRefusal(error, updatedCache), 'error.sync');
      if (mapped !== 'error.syncOffline') throw new VaultUiError(mapped);
    }
    if (!synced && existingRow?.conflict) throw new VaultUiError('error.syncConflict');

    const summary = cryptoOps.openRecordSummary(session, id, envelope);
    return { id, synced, summary };
  }

  async function buildUpdatedRecord({ existingRow, username, password, editorEmail }) {
    const session = sessionManager.getSession();
    const previous = cryptoOps.openRecordFull(session, existingRow.id, existingRow.envelope);
    const ts = now();
    const nextPassword = typeof password === 'string' ? password : previous.password;
    const passwordChanged = nextPassword !== (previous.password || '');
    const nextHistory = passwordChanged
      ? appendPasswordHistory(
          previous.password,
          previous.passwordHistory,
          nextPassword,
          previous.passwordChangedAt || previous.modifiedAt || ts,
          editorEmail,
        )
      : previous.passwordHistory;

    return {
      ...previous,
      type: 'password',
      username: typeof username === 'string' && username ? username : (previous.username || ''),
      password: nextPassword,
      passwordChangedAt: passwordChanged ? ts : (previous.passwordChangedAt || 0),
      lastUpdatedByEmail: passwordChanged ? editorEmail : (previous.lastUpdatedByEmail || ''),
      passwordHistory: nextHistory ?? [],
      modifiedAt: ts,
    };
  }

  function getSenderPageUrl(sender) {
    const page = parseMatchUrl(sender?.url || (sender?.frameId === 0 && sender.tab?.url));
    if (!page || (sender.origin !== undefined && sender.origin !== page.origin)) return '';
    if (sender.frameId === 0 && sender.tab?.url && parseMatchUrl(sender.tab.url)?.origin !== page.origin) return '';
    return page.origin;
  }

  async function finishSignOut(cache, user) {
    const fb = getFirebase();
    if (user && !ownsCache(fb, await fb.waitForAuthReady(), cache)) throw new VaultUiError('error.pendingOwner');
    review = null;
    await lockForTransition('signout');
    await clearClipboardIfDirty();
    await removeNativeEnrollment(cache);
    await fb.signOut(user);
    await storage.clearVaultCache();
    nativeAvailabilityCache = null;
    sessionManager.announce();
    return { ok: true, state: await buildState(null) };
  }

  async function exportPending(cache, masterPassword) {
    let temporary;
    try {
      if (!sameHeader(cache.header, sessionManager.getUnlockedHeader())) {
        if (typeof masterPassword !== 'string' || !masterPassword) throw new VaultUiError('error.wrongMaster');
        temporary = await cryptoOps.unlockSession(masterPassword, cache.header);
      }
      const records = cache.outbox.map(({ id, envelope }) => ({ id, envelope }));
      return (temporary ?? sessionManager.getSession()).exportBackup(JSON.stringify(records));
    } finally {
      if (temporary) cryptoOps.lockSession(temporary);
    }
  }

  async function resolvePending({ token, choice, confirmed, masterPassword }) {
    const fb = getFirebase();
    const user = await fb.waitForAuthReady();
    const cache = await vaultStorage.loadVaultCache();
    const request = review;
    if (!cache?.outbox?.length || !request || token !== request.token ||
        !ownsCache(fb, user, cache) || snapshotKey(cache) !== request.key) {
      throw new VaultUiError('error.pendingChanged');
    }
    const rebuild = request.mode === 'rebuild';
    if (choice === 'sync' && !rebuild) {
      const result = await handlers['hirz:syncVault']();
      const latest = await vaultStorage.loadVaultCache();
      if (!latest?.outbox?.length) {
        return result.ok ? finishSignOut(latest, user) : result;
      }
      if (!ownsCache(fb, await fb.waitForAuthReady(), latest)) throw new VaultUiError('error.pendingOwner');
      return { ok: false, state: await buildState(user, 'failed'), pending: pendingReview(latest, 'failed') };
    }
    if (request.mode === 'signOut') throw new VaultUiError('error.pendingChanged');
    if (choice === 'export') {
      // Preserve offline recovery for a signed-in owner. Explicit denial/revocation always wins.
      try {
        await verifyApprovedAccess(fb, user);
      } catch (error) {
        if (mapErrorKey(error) !== 'error.syncOffline') throw error;
      }
      const backup = await exportPending(cache, masterPassword);
      if (request !== review || !ownsCache(fb, await fb.waitForAuthReady(), cache)) {
        throw new VaultUiError('error.pendingChanged');
      }
      request.exported = true;
      return { ok: true, backup };
    }
    if (confirmed !== true || !(choice === 'discard' || (choice === 'saved' && request.exported))) {
      throw new VaultUiError('error.pendingChanged');
    }
    if (!rebuild) return finishSignOut(cache, user);
    await verifyApprovedAccess(fb, user);
    // Replace only after the new snapshot has been fetched successfully.
    await syncVaultForUser(user, true);
    review = null;
    return { ok: true, state: await buildState(user) };
  }

  const handlers = {
    async 'hirz:getState'() {
      return { ok: true, state: await buildState() };
    },

    async 'hirz:getContentConfig'() {
      const prefs = await ensurePrefsLoaded();
      const lang = prefs.language === 'ar' ? 'ar' : 'en';
      return {
        ok: true,
        lang,
        dir: lang === 'ar' ? 'rtl' : 'ltr',
        strings: buildContentStrings(lang),
        theme: prefs.theme,
      };
    },

    async 'hirz:setLanguage'(payload) {
      await updatePreferences({ language: payload?.language === 'ar' ? 'ar' : 'en' });
      return { ok: true, state: await buildState() };
    },

    async 'hirz:setPreferences'({ language, theme, passkeysEnabled, autoCopyTotp }) {
      if (!['en', 'ar'].includes(language) || !['light', 'dark', 'system'].includes(theme) ||
          (autoCopyTotp !== undefined && typeof autoCopyTotp !== 'boolean') ||
          typeof passkeysEnabled !== 'boolean') return { ok: false, errorKey: 'error.inputLength' };
      await updatePreferences({ language, theme, passkeysEnabled, ...(autoCopyTotp === undefined ? {} : { autoCopyTotp }) });
      return { ok: true, state: await buildState() };
    },

    async 'hirz:signIn'(payload) {
      await ensurePrefsLoaded();
      const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (!email || !password) {
        return { ok: false, errorKey: 'error.syncCredentials' };
      }
      return signIn(fb => fb.signInWithPassword(email, password), 'access.emailFailed');
    },

    async 'hirz:signInWithGoogle'() {
      await ensurePrefsLoaded();
      return signIn(async fb => fb.signInWithGoogleToken(await launchGoogleAuth()), 'access.googleFailed');
    },

    async 'hirz:signInCode'(payload) {
      await ensurePrefsLoaded();
      const step = secondStep;
      const code = typeof payload?.code === 'string' ? payload.code.trim() : '';
      if (!step) return { ok: false, errorKey: 'mfa.expired', needsCode: false };
      if (!/^[0-9]{6}$/.test(code)) return { ok: false, errorKey: 'mfa.wrongCode', needsCode: true };
      try {
        const { user } = await step.finish(code);
        if (secondStep === step) secondStep = undefined;
        return await finishSignIn(getFirebase(), user);
      } catch (error) {
        const errorKey = secondStepFeedback(error?.code);
        const retry = Boolean(errorKey) && errorKey !== 'mfa.expired' && secondStep === step;
        if (!retry && secondStep === step) secondStep = undefined;
        return { ok: false, errorKey: errorKey ?? mapErrorKey(error, step.fallback), needsCode: retry };
      }
    },

    async 'hirz:cancelSignIn'() {
      secondStep = undefined;
      return { ok: true };
    },

    async 'hirz:signOut'() {
      try {
        const cache = await vaultStorage.loadVaultCache();
        if (!cache?.outbox?.length) return await finishSignOut(cache);
        const fb = getFirebase();
        await requireOwner(fb, await fb.waitForAuthReady(), cache);
        return { ok: false, pending: pendingReview(cache, 'signOut') };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error) };
      }
    },

    async 'hirz:resolvePending'(payload) {
      try {
        return await resolvePending(payload);
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error) };
      }
    },

    async 'hirz:syncVault'() {
      await ensurePrefsLoaded();
      try {
        const fb = getFirebase();
        const user = await fb.waitForAuthReady();
        if (!user) {
          return { ok: false, errorKey: 'access.required' };
        }
        await verifyApprovedAccess(fb, user);
        const { header } = await syncVaultForUser(user);
        if (!header) {
          return { ok: false, errorKey: 'error.noCloudVault' };
        }
        return { ok: true, state: await buildState(user) };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.sync') };
      }
    },

    async 'hirz:unlockVault'(payload) {
      await ensurePrefsLoaded();
      const masterPassword = typeof payload?.masterPassword === 'string' ? payload.masterPassword : '';
      if (!masterPassword) {
        return { ok: false, errorKey: 'error.wrongMaster' };
      }

      try {
        let cache = await storage.loadVaultCache();
        if (cache?.header) {
          try { cache = (await refreshCacheForUnlock()) ?? cache; } catch (syncError) {
            return { ok: false, errorKey: mapErrorKey(syncError, 'error.sync') };
          }
          if (!cache?.header) return { ok: false, errorKey: 'access.required' };
        }
        if (!cache?.header) {
          let user = null;
          try {
            const fb = getFirebase();
            user = await fb.waitForAuthReady();
            if (user) {
              await verifyApprovedAccess(fb, user);
              await syncVaultForUser(user);
              cache = await storage.loadVaultCache();
            }
          } catch (syncError) {
            if (syncError instanceof VaultUiError) {
              return { ok: false, errorKey: syncError.key };
            }
            return { ok: false, errorKey: mapErrorKey(syncError, 'error.sync') };
          }
          if (!cache?.header) {
            return { ok: false, errorKey: user ? 'error.noCloudVault' : 'access.required' };
          }
        }

        await sessionManager.unlock(masterPassword, cache.header, cache.nameEnvelope);
        return { ok: true, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.wrongMaster') };
      }
    },

    async 'hirz:lockVault'() {
      clearPendingSave();
      await clearClipboardIfDirty();
      await sessionManager.lock('manual');
      return { ok: true, state: await buildState() };
    },

    async 'hirz:verifyMasterPassword'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const masterPassword = typeof payload?.masterPassword === 'string' ? payload.masterPassword : '';
      if (!masterPassword) {
        return { ok: false, errorKey: 'error.wrongMaster' };
      }
      try {
        const cache = await storage.loadVaultCache();
        if (!cache?.header) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const tempSession = await cryptoOps.unlockSession(masterPassword, cache.header);
        cryptoOps.lockSession(tempSession);
        await sessionManager.touchActivity();
        return { ok: true };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.wrongMaster') };
      }
    },

    async 'hirz:enrollBiometric'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const masterPassword = typeof payload?.masterPassword === 'string' ? payload.masterPassword : '';
      const credentialId = typeof payload?.credentialId === 'string' ? payload.credentialId : '';
      const salt = typeof payload?.salt === 'string' ? payload.salt : '';
      const prfSecret = payload?.prfSecret;
      if (!masterPassword) {
        return { ok: false, errorKey: 'error.wrongMaster' };
      }
      if (!credentialId || !salt || !prfSecret) {
        return { ok: false, errorKey: 'passkey.failed' };
      }
      try {
        const cache = await storage.loadVaultCache();
        if (!cache?.header) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const envelope = await cryptoOps.wrapPasskey(prfSecret, masterPassword, cache.header);
        const enrollment = {
          vaultId: cache.header.vaultId,
          credentialId,
          salt,
          envelope,
        };
        if (typeof storage.saveBiometricEnrollment === 'function') {
          await storage.saveBiometricEnrollment(enrollment);
        } else {
          await storage.saveVaultCache({ ...cache, biometric: enrollment });
        }
        nativeAvailabilityCache = null;
        await sessionManager.touchActivity();
        return { ok: true, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed') };
      }
    },

    async 'hirz:disableBiometric'() {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      try {
        const cache = await storage.loadVaultCache();
        if (cache?.biometric?.provider === 'native' && cache?.header?.vaultId) {
          await callNativeHost({ action: 'remove', vaultId: cache.header.vaultId });
        }
        if (typeof storage.clearBiometricEnrollment === 'function') {
          await storage.clearBiometricEnrollment();
        } else {
          const cache = await storage.loadVaultCache();
          if (cache) {
            await storage.saveVaultCache({ ...cache, biometric: null });
          }
        }
        nativeAvailabilityCache = null;
        await sessionManager.touchActivity();
        return { ok: true, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:probeNativeBiometric'() {
      const available = await checkNativeAvailability({ force: true });
      return { ok: true, available };
    },

    async 'hirz:enrollNativeBiometric'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const masterPassword = typeof payload?.masterPassword === 'string' ? payload.masterPassword : '';
      if (!masterPassword) {
        return { ok: false, errorKey: 'error.wrongMaster' };
      }
      let nativeSecret = '';
      try {
        const cache = await storage.loadVaultCache();
        if (!cache?.header) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const prefs = await ensurePrefsLoaded();
        nativeSecret = randomBase64Url(32);
        const nativeRes = await nativeConsent({
          action: 'enroll',
          vaultId: cache.header.vaultId,
          secret: nativeSecret,
          arabic: prefs.language === 'ar',
        });
        if (!nativeRes?.ok) {
          nativeSecret = '';
          return { ok: false, errorKey: nativeRes?.errorKey || 'passkey.failed' };
        }
        const envelope = await cryptoOps.wrapPasskey(nativeSecret, masterPassword, cache.header);
        nativeSecret = '';
        const enrollment = {
          vaultId: cache.header.vaultId,
          credentialId: typeof payload.credentialId === 'string' ? payload.credentialId : randomBase64Url(24),
          salt: typeof payload.salt === 'string' ? payload.salt : randomBase64Url(32),
          provider: 'native',
          envelope,
        };
        nativeAvailabilityCache = { available: true, checkedAt: now() };
        if (payload.credentialId) {
          // The page saves it. The popup closes when Windows Hello takes the focus, and then this does it.
          setTimeout(() => void storage.loadVaultCache().then(current =>
            sameHeader(current?.header, cache.header) && !current.biometric ? storage.saveBiometricEnrollment(enrollment) : null)
            .catch(() => {}), 1500);
          await sessionManager.touchActivity();
          return { ok: true, envelope };
        }
        if (typeof storage.saveBiometricEnrollment === 'function') {
          await storage.saveBiometricEnrollment(enrollment);
        } else {
          await storage.saveVaultCache({ ...cache, biometric: enrollment });
        }
        nativeAvailabilityCache = { available: true, checkedAt: now() };
        await sessionManager.touchActivity();
        return { ok: true, state: await buildState() };
      } catch (error) {
        nativeSecret = '';
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed') };
      }
    },

    async 'hirz:getBiometricParams'() {
      try {
        const cache = await storage.loadVaultCache();
        if (!cache?.header || !cache?.biometric || cache.biometric.vaultId !== cache.header.vaultId) {
          return { ok: false, errorKey: 'passkey.failed' };
        }
        return {
          ok: true,
          credentialId: cache.biometric.credentialId,
          salt: cache.biometric.salt,
          provider: cache.biometric.provider || 'webauthn',
        };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed') };
      }
    },

    async 'hirz:unlockWithBiometric'(payload) {
      await ensurePrefsLoaded();
      const prfSecret = payload?.prfSecret;
      if (!prfSecret) {
        return { ok: false, errorKey: 'passkey.failed' };
      }
      try {
        let cache = await storage.loadVaultCache();
        if (cache?.header) cache = (await refreshCacheForUnlock().catch(() => null)) ?? await storage.loadVaultCache();
        if (!cache?.header || !cache?.biometric || cache.biometric.vaultId !== cache.header.vaultId) {
          return { ok: false, errorKey: 'passkey.failed' };
        }
        await sessionManager.unlockWithPasskey(
          prfSecret,
          cache.header,
          cache.biometric.envelope,
          cache.nameEnvelope,
        );
        return { ok: true, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed'), errorType: errorType(error) };
      }
    },

    async 'hirz:getFavicon'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) return { ok: true, favicon: null };
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) return { ok: true, favicon: null };
        const favicon = typeof cryptoOps.openRecordFavicon === 'function'
          ? cryptoOps.openRecordFavicon(session, row.id, row.envelope)
          : '';
        return { ok: true, favicon: favicon || null };
      } catch {
        return { ok: true, favicon: null };
      }
    },

    async 'hirz:getAvatar'() {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        for (const row of cache?.records ?? []) {
          const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
          if (summary?.type === 'avatar') {
            const photo = typeof cryptoOps.openAvatarPhoto === 'function'
              ? cryptoOps.openAvatarPhoto(session, row.id, row.envelope)
              : '';
            return { ok: true, photo: photo || null };
          }
        }
        return { ok: true, photo: null };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:trashItem'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) return { ok: false, errorKey: 'error.missingLocal' };
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const existingRow = (cache?.records ?? []).find(entry => entry.id === id);
        if (!existingRow) return { ok: false, errorKey: 'error.missingLocal' };
        const previous = cryptoOps.openRecordForUpdate(session, existingRow.id, existingRow.envelope);
        if (previous.trashed === true) return { ok: true, id, synced: true, unchanged: true };
        const ts = now();
        const nextData = { ...previous, trashed: true, trashedAt: ts, modifiedAt: ts };
        const saved = await persistAndSyncRecord({ id, nextData, existingRow });
        await sessionManager.touchActivity();
        return { ok: true, id: saved.id, synced: saved.synced, item: saved.summary };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:restoreItem'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) return { ok: false, errorKey: 'error.missingLocal' };
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const existingRow = (cache?.records ?? []).find(entry => entry.id === id);
        if (!existingRow) return { ok: false, errorKey: 'error.missingLocal' };
        const previous = cryptoOps.openRecordForUpdate(session, existingRow.id, existingRow.envelope);
        if (previous.trashed !== true) return { ok: true, id, synced: true, unchanged: true };
        const nextData = { ...previous, trashed: false, trashedAt: 0, modifiedAt: now() };
        const saved = await persistAndSyncRecord({ id, nextData, existingRow });
        await sessionManager.touchActivity();
        return { ok: true, id: saved.id, synced: saved.synced, item: saved.summary };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    // A page that only shows the vault is `passive`: opening it is not activity and leaves the auto-lock time alone.
    async 'hirz:listItems'({ passive } = {}) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const items = listActivePasswordItems(session, cache);
        const { folders, trash, otherItems, shared } = listVaultExtras(session, cache);
        if (!passive) await sessionManager.touchActivity();
        return { ok: true, items, otherItems, shared, folders, trash, hasSyncConflict: cache.records.some(row => row.conflict) };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:getItemField'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      const field = payload?.field;
      if (!id) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }
      if (!ALLOWED_SECRET_FIELDS.has(field)) {
        return { ok: false, errorKey: 'error.unsupportedField' };
      }

      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const value = cryptoOps.openRecordField(session, row.id, row.envelope, field);
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return { ok: true, value };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.passwordUnavailable') };
      }
    },

    async 'hirz:getItemForEdit'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const item = cryptoOps.openRecordForEdit(session, row.id, row.envelope);
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return { ok: true, item };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.passwordUnavailable') };
      }
    },

    async 'hirz:getItemHealth'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const health = assessPasswordHealth(session, cache, id);
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return health ? { ok: true, health } : { ok: false, errorKey: 'error.passwordUnavailable' };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:moveItem'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      const folderId = typeof payload?.folderId === 'string' ? payload.folderId : '';
      if (!id) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const records = cache?.records ?? [];
        const existingRow = records.find(entry => entry.id === id);
        if (!existingRow) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        if (folderId) {
          const folderRow = records.find(entry => entry.id === folderId);
          const folder = folderRow && cryptoOps.openRecordSummary(session, folderRow.id, folderRow.envelope);
          if (!folder || folder.type !== 'folder' || folder.trashed) {
            return { ok: false, errorKey: 'error.missingLocal' };
          }
        }
        const previous = cryptoOps.openRecordForUpdate(session, existingRow.id, existingRow.envelope);
        if (previous.trashed === true || previous.type === 'sharedItem') return { ok: false, errorKey: 'error.passwordUnavailable' };
        if ((previous.folderId || '') === folderId) {
          return { ok: true, id, synced: true, unchanged: true };
        }
        const nextData = { ...previous, type: previous.type || 'password', folderId, modifiedAt: now() };
        const saved = await persistAndSyncRecord({ id, nextData, existingRow });
        await sessionManager.touchActivity();
        return { ok: true, id: saved.id, synced: saved.synced, item: saved.summary };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:createFolder'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
      if (!title || title.length > 120) {
        return { ok: false, errorKey: 'error.inputLength' };
      }
      try {
        const id = await cryptoOps.generateNewRecordId();
        const nextData = { type: 'folder', title, modifiedAt: now() };
        const saved = await persistAndSyncRecord({ id, nextData, existingRow: null });
        await sessionManager.touchActivity();
        return { ok: true, id: saved.id, synced: saved.synced };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:saveItem'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const idInput = typeof payload?.id === 'string' ? payload.id.trim() : '';
        const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
        if (!title || title.length > 120) {
          return { ok: false, errorKey: 'error.inputLength' };
        }

        const username = typeof payload?.username === 'string' ? payload.username.slice(0, 320) : '';
        const password = typeof payload?.password === 'string' ? payload.password : '';
        if (password.length > 4096) {
          return { ok: false, errorKey: 'error.inputLength' };
        }
        const url = normalizeWebsiteInput(payload?.url ?? '');
        const rawWebsites = Array.isArray(payload?.websites) ? payload.websites : [];
        const websites = [...new Set(rawWebsites.map(normalizeWebsiteInput).filter(Boolean))]
          .filter(site => site !== url)
          .slice(0, 6);

        const totpRaw = typeof payload?.totp === 'string' ? payload.totp.trim() : '';
        if (totpRaw) {
          try {
            parseTotp(totpRaw);
          } catch {
            return { ok: false, errorKey: 'totp.invalid' };
          }
        }

        const notes = typeof payload?.notes === 'string' ? payload.notes : '';
        const favorite = payload?.favorite === true;
        const folderIdRaw = typeof payload?.folderId === 'string' ? payload.folderId.trim() : undefined;
        let folderIdResolved;
        if (folderIdRaw !== undefined) {
          if (folderIdRaw) {
            const folderRow = (cache?.records ?? []).find(entry => entry.id === folderIdRaw);
            const folder = folderRow && cryptoOps.openRecordSummary(session, folderRow.id, folderRow.envelope);
            if (!folder || folder.type !== 'folder' || folder.trashed) {
              return { ok: false, errorKey: 'error.missingLocal' };
            }
          }
          folderIdResolved = folderIdRaw;
        }
        const editorEmail = cache?.account?.email ?? '';
        const ts = now();

        let id;
        let existingRow = null;
        let nextData;

        if (idInput) {
          existingRow = (cache?.records ?? []).find(entry => entry.id === idInput) ?? null;
          if (!existingRow) {
            return { ok: false, errorKey: 'error.missingLocal' };
          }
          const previous = cryptoOps.openRecordFull(session, existingRow.id, existingRow.envelope);
          const passwordChanged = password !== (previous.password || '');
          const nextHistory = passwordChanged
            ? appendPasswordHistory(
                previous.password,
                previous.passwordHistory,
                password,
                previous.passwordChangedAt || previous.modifiedAt || ts,
                editorEmail,
              )
            : previous.passwordHistory;
          id = existingRow.id;
          nextData = {
            ...previous,
            type: 'password',
            title,
            username,
            password,
            url,
            websites,
            totp: totpRaw,
            notes,
            ...(folderIdResolved !== undefined ? { folderId: folderIdResolved } : {}),
            favorite,
            passwordChangedAt: passwordChanged ? ts : (previous.passwordChangedAt || 0),
            lastUpdatedByEmail: passwordChanged ? editorEmail : (previous.lastUpdatedByEmail || ''),
            passwordHistory: nextHistory ?? [],
            modifiedAt: ts,
          };
        } else {
          id = await cryptoOps.generateNewRecordId();
          nextData = {
            type: 'password',
            title,
            username,
            password,
            url,
            websites,
            totp: totpRaw,
            notes,
            ...(folderIdResolved !== undefined ? { folderId: folderIdResolved } : {}),
            favorite,
            trashed: false,
            modifiedAt: ts,
            passwordChangedAt: password ? ts : 0,
            lastUpdatedByEmail: password ? editorEmail : '',
            passwordHistory: [],
          };
        }

        const saved = await persistAndSyncRecord({ id, nextData, existingRow });
        await sessionManager.touchActivity();
        return {
          ok: true,
          id: saved.id,
          synced: saved.synced,
          item: saved.summary,
          state: await buildState(),
        };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    /** A note, card, contact or document. Its hidden values come only with `secrets`. */
    async 'hirz:getTotpCode'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const totpResult = await cryptoOps.openRecordTotpCode(session, row.id, row.envelope, now());
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return { ok: true, ...totpResult };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'totp.invalid') };
      }
    },

    async 'hirz:generatePassword'(payload, sender) {
      try {
        const password = await cryptoOps.generatePasswordValue({
          length: payload?.length ?? 20,
          uppercase: payload?.uppercase ?? true,
          lowercase: payload?.lowercase ?? true,
          digits: payload?.digits ?? true,
          symbols: payload?.symbols ?? true,
        });
        if (!sender?.tab && sessionManager.isUnlocked()) {
          await sessionManager.touchActivity();
        }
        return { ok: true, password };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.inputLength') };
      }
    },

    async 'hirz:requestUnlockAndFill'(_payload, sender) {
      const tabId = sender?.tab?.id;
      const pageUrl = getSenderPageUrl(sender);
      const saved = setPendingFill(tabId, pageUrl);
      let openedPopup = false;
      if (saved && typeof chrome !== 'undefined' && typeof chrome?.action?.openPopup === 'function') {
        const quickUrl = `popup.html?mode=quickfill&tabId=${encodeURIComponent(String(tabId))}`;
        try {
          if (typeof chrome.action?.setPopup === 'function') {
            await chrome.action.setPopup({ popup: quickUrl });
          }
          await chrome.action.openPopup();
          openedPopup = true;
        } catch {
          openedPopup = false;
        } finally {
          if (typeof chrome.action?.setPopup === 'function') {
            await chrome.action.setPopup({ popup: 'popup.html' }).catch(() => {});
          }
        }
      }
      return { ok: true, openedPopup };
    },

    async 'hirz:consumePendingFill'(payload) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      pruneExpiredPendingSaves();
      const tabId = Number(payload?.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        return { ok: true, hasPending: false };
      }
      const entry = pendingFillByTab.get(tabId);
      if (!entry) {
        return { ok: true, hasPending: false };
      }
      pendingFillByTab.delete(tabId);
      const tab = await tabs.get(tabId).catch(() => null);
      if (parseMatchUrl(tab?.url)?.origin !== entry.origin) return { ok: true, hasPending: false };
      return { ok: true, hasPending: true, origin: entry.origin };
    },

    async 'hirz:unlockInline'(payload) {
      const res = await handlers['hirz:unlockVault']({
        masterPassword: typeof payload?.masterPassword === 'string' ? payload.masterPassword : '',
      });
      return res.ok ? { ok: true } : { ok: false, errorKey: res.errorKey || 'error.wrongMaster' };
    },

    /** A page gave up its prompt. An answer that still comes opens nothing, and an open vault stays open. */
    async 'hirz:cancelBiometricInline'() {
      if (inlineBiometricInFlight) {
        if (!sessionManager.isUnlocked()) lockEpoch++;
        nativePrompt?.abort();
        await inlineBiometricInFlight.catch(() => {});
      }
      return { ok: true };
    },

    async 'hirz:unlockBiometricInline'() {
      if (sessionManager.isUnlocked()) {
        return { ok: true };
      }
      if (inlineBiometricInFlight) {
        return inlineBiometricInFlight;
      }

      const epoch = lockEpoch;
      inlineBiometricInFlight = (async () => {
        if (sessionManager.isUnlocked()) {
          return { ok: true };
        }
        const cache = await storage.loadVaultCache();
        if (!cache?.header || !cache?.biometric || cache.biometric.vaultId !== cache.header.vaultId) {
          return { ok: false, errorKey: 'passkey.failed' };
        }

        if (cache.biometric.provider === 'native') {
          const prefs = await ensurePrefsLoaded();
          const active = () => epoch === lockEpoch && !sessionManager.isUnlocked();
          if (!active()) return { ok: false, errorKey: 'passkey.canceled' };
          const result = await nativeUnlock(cache.header.vaultId, prefs);
          if (!result.ok) return result;
          const current = await storage.loadVaultCache();
          if (!active() || !sameHeader(cache.header, current?.header) ||
              current.biometric?.credentialId !== cache.biometric.credentialId) {
            return { ok: false, errorKey: 'passkey.canceled' };
          }
          await sessionManager.unlockWithPasskey(result.secret, cache.header, cache.biometric.envelope,
            cache.nameEnvelope, active);
          return { ok: sessionManager.isUnlocked() };
        }

        if (typeof launchBiometricBridge === 'function') {
          const res = await launchBiometricBridge();
          if (res?.prfSecret) {
            const unlockRes = await handlers['hirz:unlockWithBiometric']({ prfSecret: res.prfSecret });
            return unlockRes.ok ? { ok: true } : { ok: false, errorKey: unlockRes.errorKey || 'passkey.failed' };
          }
          return { ok: false, errorKey: res?.errorKey || 'passkey.failed' };
        }

        const windowsApi = globalThis.chrome?.windows;
        const runtimeApi = globalThis.chrome?.runtime;
        if (!windowsApi?.create || !runtimeApi?.getURL) {
          return { ok: false, errorKey: 'passkey.unsupported' };
        }

        const req = randomOAuthToken();
        return new Promise(resolve => {
          const finish = result => {
            const entry = pendingBiometricBridges.get(req);
            if (!entry) return;
            pendingBiometricBridges.delete(req);
            clearTimeout(entry.timer);
            if (entry.windowId !== undefined) {
              windowsApi.remove?.(entry.windowId).catch(() => {});
            }
            resolve(result);
          };

          const timer = setTimeout(() => {
            finish({ ok: false, errorKey: 'passkey.canceled' });
          }, 30_000);

          pendingBiometricBridges.set(req, { resolve: finish, timer, windowId: undefined });

          const bridgeUrl = `${runtimeApi.getURL('unlock-bridge.html')}?req=${encodeURIComponent(req)}`;
          windowsApi.create({
            url: bridgeUrl,
            type: 'popup',
            width: 320,
            height: 180,
            focused: true,
          }).then(win => {
            const entry = pendingBiometricBridges.get(req);
            if (entry && win?.id !== undefined) {
              entry.windowId = win.id;
            }
          }).catch(() => {
            finish({ ok: false, errorKey: 'passkey.failed' });
          });
        });
      })();

      try {
        return await inlineBiometricInFlight;
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed') };
      } finally {
        inlineBiometricInFlight = null;
      }
    },

    async 'hirz:completeBiometricBridge'(payload) {
      const req = typeof payload?.req === 'string' ? payload.req : '';
      const entry = pendingBiometricBridges.get(req);
      if (!entry) {
        return { ok: false, errorKey: 'passkey.failed' };
      }
      if (payload?.errorKey) {
        entry.resolve({ ok: false, errorKey: payload.errorKey });
        return { ok: true };
      }
      const unlockRes = await handlers['hirz:unlockWithBiometric']({ prfSecret: payload?.prfSecret });
      entry.resolve(
        unlockRes.ok
          ? { ok: true }
          : { ok: false, errorKey: unlockRes.errorKey || 'passkey.failed' },
      );
      return { ok: unlockRes.ok };
    },

    async 'hirz:getMatchesForTab'(payload, sender) {
      const pageUrl = getSenderPageUrl(sender);
      const cache = await storage.loadVaultCache();
      const biometricEnabled = Boolean(
        cache?.biometric && cache?.header && cache.biometric.vaultId === cache.header.vaultId,
      );
      const biometricProvider = biometricEnabled ? (cache.biometric.provider || 'webauthn') : null;
      const unlocked = sessionManager.isUnlocked();
      const nativeBiometricReady = biometricEnabled && biometricProvider === 'native' && !unlocked
        ? await checkNativeAvailability({ explicit: payload?.explicit === true })
        : false;
      if (!parseMatchUrl(pageUrl)) {
        return {
          ok: true,
          unlocked,
          biometricEnabled,
          biometricProvider,
          nativeBiometricReady,
          matches: [],
        };
      }
      if (!unlocked) {
        return {
          ok: true,
          unlocked: false,
          biometricEnabled,
          biometricProvider,
          nativeBiometricReady,
          matches: [],
        };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const items = listActivePasswordItems(session, cache);
        const matches = findMatchingItems(pageUrl, items).map(({ item, match }) => ({
          id: item.id,
          title: item.title,
          username: item.username,
          hasTotp: Boolean(item.hasTotp),
          passkey: Boolean(item.hasSiteKey),
          matchType: match.matchType,
        }));
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return {
          ok: true,
          unlocked: true,
          biometricEnabled,
          biometricProvider,
          nativeBiometricReady: false,
          matches,
        };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:getFillCredentials'(payload, sender) {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      const pageUrl = getSenderPageUrl(sender);
      const id = typeof payload?.id === 'string' ? payload.id : '';
      if (!id || !parseMatchUrl(pageUrl)) {
        return { ok: false, errorKey: 'autofill.tabMismatch' };
      }
      try {
        const session = sessionManager.getSession();
        const valid = guardSession(session);
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
        if (!summary || summary.trashed || summary.type !== 'password' || summary.passkeyOnly || !matchPageUrl(pageUrl, summary)) {
          return { ok: false, errorKey: 'autofill.tabMismatch' };
        }
        const kind = payload.kind ?? 'login';
        if (!['login', 'autoCopy', 'copy', 'totp', 'username', 'password'].includes(kind)) {
          return { ok: false, errorKey: 'error.unsupportedField' };
        }
        if (kind === 'autoCopy' || kind === 'copy' || kind === 'totp') {
          if (!summary.hasTotp || (kind === 'autoCopy' && (await ensurePrefsLoaded()).autoCopyTotp === false)) {
            return { ok: false, skipped: true };
          }
          const { code } = await cryptoOps.openRecordTotpCode(session, row.id, row.envelope, now());
          if (!valid()) return { ok: false, errorKey: 'error.locked' };
          if (kind !== 'autoCopy') await sessionManager.touchActivity();
          if (!valid()) return { ok: false, errorKey: 'error.locked' };
          if (kind === 'totp') return { ok: true, totpCode: code };
          if (!await copyCode(code, valid)) return { ok: false };
          if (!valid()) {
            await clearClipboard().catch(() => false);
            return { ok: false, errorKey: 'error.locked' };
          }
          await handlers['hirz:scheduleClipboardClear']();
          return { ok: true, copied: true };
        }
        if (kind === 'username' || kind === 'password') {
          const value = cryptoOps.openRecordField(session, row.id, row.envelope, kind);
          await sessionManager.touchActivity();
          if (!valid()) return { ok: false, errorKey: 'error.locked' };
          return { ok: true, [kind]: value };
        }
        const username = cryptoOps.openRecordField(session, row.id, row.envelope, 'username');
        const password = cryptoOps.openRecordField(session, row.id, row.envelope, 'password');
        let totpCode = '';
        if (payload?.includeTotp && summary.hasTotp) {
          try {
            const totpRes = await cryptoOps.openRecordTotpCode(session, row.id, row.envelope, now());
            totpCode = totpRes.code;
          } catch {
            totpCode = '';
          }
        }
        await sessionManager.touchActivity();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        return { ok: true, username, password, ...(totpCode ? { totpCode } : {}) };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.passwordUnavailable') };
      }
    },

    async 'hirz:reportCapturedCredentials'(payload, sender) {
      if (!sessionManager.isUnlocked()) {
        return { ok: true, mode: 'locked' };
      }
      const pageUrl = getSenderPageUrl(sender);
      const parsedPage = parseMatchUrl(pageUrl);
      const tabId = sender?.tab?.id;
      if (!parsedPage || tabId === undefined || tabId === null) {
        return { ok: true, mode: 'none' };
      }

      const username = typeof payload?.username === 'string' ? payload.username.trim().slice(0, 320) : '';
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (!password || password.length > 4096) {
        return { ok: true, mode: 'none' };
      }

      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const items = listActivePasswordItems(session, cache);
        const matches = findMatchingItems(pageUrl, items);

        const rowMap = new Map((cache?.records ?? []).map(r => [r.id, r]));
        let updateCandidate = null;

        for (const { item } of matches) {
          const row = rowMap.get(item.id);
          if (!row) continue;
          const savedPassword = cryptoOps.openRecordField(session, row.id, row.envelope, 'password');
          const savedUser = (item.username || '').trim().toLowerCase();
          const capUser = username.toLowerCase();
          if (savedPassword === password && (!capUser || !savedUser || savedUser === capUser)) {
            return { ok: true, mode: 'none' };
          }
          if (!updateCandidate && (!capUser || !savedUser || savedUser === capUser)) {
            updateCandidate = item;
          }
        }

        pruneExpiredPendingSaves();
        const domain = parsedPage.host;
        const entry = {
          mode: updateCandidate ? 'update' : 'save',
          candidateId: updateCandidate?.id ?? null,
          title: updateCandidate?.title || domain,
          domain,
          origin: parsedPage.origin,
          username,
          password,
          expiresAt: now() + PENDING_SAVE_TTL_MS,
        };
        pendingSavesByTab.set(tabId, entry);
        await sessionManager.touchActivity();

        return {
          ok: true,
          mode: entry.mode,
          candidateId: entry.candidateId,
          title: entry.title,
          domain: entry.domain,
          username: entry.username,
        };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:getPendingSave'(_payload, sender) {
      if (!sessionManager.isUnlocked()) {
        clearPendingSave();
        return { ok: true, pending: null };
      }
      pruneExpiredPendingSaves();
      const tabId = sender?.tab?.id;
      const parsedPage = parseMatchUrl(getSenderPageUrl(sender));
      if (tabId === undefined || tabId === null || !parsedPage) {
        return { ok: true, pending: null };
      }
      const entry = pendingSavesByTab.get(tabId);
      if (!entry || entry.origin !== parsedPage.origin) {
        return { ok: true, pending: null };
      }
      return {
        ok: true,
        pending: {
          mode: entry.mode,
          candidateId: entry.candidateId,
          title: entry.title,
          domain: entry.domain,
          username: entry.username,
        },
      };
    },

    async 'hirz:confirmPendingSave'(payload, sender) {
      if (!sessionManager.isUnlocked()) {
        clearPendingSave();
        return { ok: false, errorKey: 'error.locked' };
      }
      pruneExpiredPendingSaves();
      const tabId = sender?.tab?.id;
      const parsedPage = parseMatchUrl(getSenderPageUrl(sender));
      const entry = tabId !== undefined && tabId !== null ? pendingSavesByTab.get(tabId) : null;
      if (!entry || !parsedPage || entry.origin !== parsedPage.origin) {
        return { ok: false, errorKey: 'error.missingLocal' };
      }

      pendingSavesByTab.delete(tabId);
      const { username, password, origin, domain, mode } = entry;

      if (
        typeof payload?.candidateId === 'string' &&
        payload.candidateId &&
        payload.candidateId !== entry.candidateId
      ) {
        return { ok: false, errorKey: 'error.unsupportedAction' };
      }

      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const editorEmail = cache?.account?.email ?? '';
        const targetId = entry.candidateId;

        if (mode === 'update' && targetId) {
          const existingRow = (cache?.records ?? []).find(row => row.id === targetId);
          if (!existingRow) {
            return { ok: false, errorKey: 'error.missingLocal' };
          }
          const summary = cryptoOps.openRecordSummary(session, existingRow.id, existingRow.envelope);
          if (!summary || summary.trashed || summary.type !== 'password' || summary.passkeyOnly || !matchPageUrl(origin, summary)) {
            return { ok: false, errorKey: 'autofill.tabMismatch' };
          }
          const nextData = await buildUpdatedRecord({
            existingRow,
            username,
            password,
            editorEmail,
          });
          const saved = await persistAndSyncRecord({
            id: existingRow.id,
            nextData,
            existingRow,
          });
          await sessionManager.touchActivity();
          return { ok: true, id: saved.id, synced: saved.synced };
        }

        const id = await cryptoOps.generateNewRecordId();
        const ts = now();
        const nextData = {
          type: 'password',
          title: domain,
          username,
          password,
          url: origin,
          websites: [],
          totp: '',
          notes: '',
          favorite: false,
          trashed: false,
          modifiedAt: ts,
          passwordChangedAt: ts,
          lastUpdatedByEmail: editorEmail,
          passwordHistory: [],
        };
        const saved = await persistAndSyncRecord({
          id,
          nextData,
          existingRow: null,
        });
        await sessionManager.touchActivity();
        return { ok: true, id: saved.id, synced: saved.synced };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:dismissPendingSave'(_payload, sender) {
      const tabId = sender?.tab?.id;
      if (pendingSavesByTab.get(tabId)?.origin === getSenderPageUrl(sender)) {
        pendingSavesByTab.delete(tabId);
      }
      return { ok: true };
    },

    async 'hirz:fillTab'(payload) {
      const tabId = Number(payload?.tabId);
      const kind = payload?.kind;
      if (!Number.isInteger(tabId) || tabId < 0 || !['login', 'totp', 'generated'].includes(kind)) {
        return { ok: false, errorKey: 'error.unsupportedAction' };
      }
      if (!tabs?.get || !tabs?.sendMessage) {
        return { ok: false, errorKey: 'error.generic' };
      }

      if (!sessionManager.isUnlocked()) return { ok: false, errorKey: 'error.locked' };
      const session = sessionManager.getSession();
      const valid = guardSession(session);
      try {
        const tab = await tabs.get(tabId);
        const page = parseMatchUrl(tab?.url);
        if (!page || page.origin !== payload.origin) return { ok: false, errorKey: 'autofill.tabMismatch' };
        const msg = { action: 'hirz:fillFromPopup', kind, origin: page.origin };
        if (kind === 'generated') {
          if (!valid()) return { ok: false, errorKey: 'error.locked' };
          if (typeof payload.value !== 'string' || !payload.value) return { ok: false, errorKey: 'error.inputLength' };
          const response = await tabs.sendMessage(tabId, { ...msg, value: payload.value }, { frameId: 0 });
          return response?.ok ? { ok: true } : { ok: false, errorKey: response?.errorKey || 'autofill.noFields' };
        }

        const id = typeof payload?.id === 'string' ? payload.id : '';
        if (!id) return { ok: false, errorKey: 'error.missingLocal' };
        const cache = await storage.loadVaultCache();
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) return { ok: false, errorKey: 'error.missingLocal' };

        const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
        if (!summary || summary.trashed || summary.type !== 'password' || summary.passkeyOnly || !matchPageUrl(page.origin, summary)) {
          return { ok: false, errorKey: 'autofill.tabMismatch' };
        }

        if (kind === 'login') {
          if (summary.hasTotp) msg.autoCopyId = id;
          msg.username = cryptoOps.openRecordField(session, row.id, row.envelope, 'username');
          msg.password = cryptoOps.openRecordField(session, row.id, row.envelope, 'password');
        }
        if (summary.hasTotp) {
          try {
            const totpRes = await cryptoOps.openRecordTotpCode(session, row.id, row.envelope, now());
            msg.totpCode = totpRes.code;
          } catch {
            if (kind === 'totp') return { ok: false, errorKey: 'totp.invalid' };
          }
        } else if (kind === 'totp') {
          return { ok: false, errorKey: 'totp.invalid' };
        }

        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const current = await tabs.get(tabId);
        if (parseMatchUrl(current?.url)?.origin !== page.origin) return { ok: false, errorKey: 'autofill.tabMismatch' };
        if (!valid()) return { ok: false, errorKey: 'error.locked' };
        const response = await tabs.sendMessage(tabId, msg, { frameId: 0 });
        await sessionManager.touchActivity();
        return response?.ok ? { ok: true } : { ok: false, errorKey: response?.errorKey || 'autofill.noFields' };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'autofill.noFields') };
      }
    },

    async 'hirz:scheduleClipboardClear'({ after } = {}) {
      clipboardDirty = true;
      clearTimeout(clipboardTimer);
      // An alarm cannot ring sooner than in 30 seconds. The timer keeps a shorter time that the user chose.
      if (after < 30_000) clipboardTimer = setTimeout(() => void clearClipboardIfDirty(), after);
      if (alarms?.clear) {
        await alarms.clear(CLIPBOARD_CLEAR_ALARM).catch(() => {});
      }
      if (alarms?.create) {
        await alarms.create(CLIPBOARD_CLEAR_ALARM, { delayInMinutes: Math.max(0.5, (after ?? 0) / 60_000) });
      }
      return { ok: true };
    },

    async 'hirz:setAutoLockMinutes'(payload) {
      const minutes = Number(payload?.minutes);
      if (!ALLOWED_AUTO_LOCK_MINUTES.includes(minutes)) {
        return { ok: false, errorKey: 'error.inputLength' };
      }
      try {
        await updatePreferences({ autoLockMinutes: minutes });
        return { ok: true, autoLockMinutes: minutes, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    // --- For the app's own pages, which run in the popup and in the full page.

    async 'hirz:vaultStatus'() {
      await ensurePrefsLoaded();
      const { unlocked, vaultId } = sessionManager.getStatus();
      return { ok: true, unlocked, vaultId };
    },

    async 'hirz:vaultOpen'({ password, secret, header, envelope }) {
      await ensurePrefsLoaded();
      const bytes = unpack(password ?? secret);
      try {
        if (password) await sessionManager.unlock(bytes, header);
        else if (secret) await sessionManager.unlockWithPasskey(bytes, header, envelope);
        else if (!sameHeader(sessionManager.getUnlockedHeader(), header)) return { ok: false, errorKey: 'error.locked' };
        return { ok: true };
      } catch (error) {
        return error instanceof VaultUiError ? { ok: false, errorKey: error.key } : { ok: false, raw: error?.message || 'Error' };
      } finally {
        bytes?.fill?.(0);
      }
    },

    async 'hirz:vaultCall'({ op, args }) {
      if (!appVault?.operations || !VAULT_CALLS.has(op)) return { ok: false, errorKey: 'error.unsupportedAction' };
      const values = args.map(unpack);
      try {
        appVault.adopt(sessionManager.getSession());
        return { ok: true, value: pack(await appVault.operations[op](...values)) };
      } catch (error) {
        return error instanceof VaultUiError ? { ok: false, errorKey: error.key } : { ok: false, raw: error?.message || 'Error' };
      } finally {
        for (const value of values) if (value instanceof Uint8Array) value.fill(0);
      }
    },

    async 'hirz:verifyNativeBiometric'() {
      const cache = await storage.loadVaultCache();
      if (cache?.biometric?.provider !== 'native') return { ok: false, errorKey: 'totp.setup' };
      const result = await nativeUnlock(cache.header.vaultId, await ensurePrefsLoaded());
      return result.ok ? { ok: true } : { ok: false, errorKey: result.errorKey };
    },

    async 'hirz:removeNativeBiometric'({ vaultId }) {
      if (typeof vaultId === 'string' && /^[0-9a-f]{32}$/.test(vaultId)) await callNativeHost({ action: 'remove', vaultId });
      return { ok: true };
    },

    // The popup closes when Google's window opens. The answer then waits a moment, in memory only, for the popup to come back.
    async 'hirz:googleToken'() {
      if (googleWaiting && now() - googleWaiting.at < 120_000) return { ok: true, token: googleWaiting.token };
      googleWaiting = null;
      try {
        const token = await launchGoogleAuth();
        const mine = googleWaiting = { token, at: now() };
        setTimeout(() => { if (googleWaiting === mine) void globalThis.chrome?.action?.openPopup?.().catch(() => {}); }, 700);
        setTimeout(() => { if (googleWaiting === mine) googleWaiting = null; }, 120_000);
        return { ok: true, token };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'access.googleFailed') };
      }
    },

    async 'hirz:googleWaiting'({ taken } = {}) {
      if (taken) googleWaiting = null;
      return { ok: true, waiting: Boolean(googleWaiting) };
    },

    async 'hirz:setDraft'({ vaultId, draft }) {
      const mine = draft && sessionManager.isUnlocked() && sessionManager.getUnlockedHeader()?.vaultId === vaultId;
      itemDraft = mine ? { vaultId, draft } : null;
      return { ok: true };
    },

    async 'hirz:getDraft'({ vaultId }) {
      if (!sessionManager.isUnlocked()) itemDraft = null;
      return { ok: true, draft: itemDraft?.vaultId === vaultId ? itemDraft.draft : null };
    },

    async 'hirz:touchActivity'() {
      const touched = await sessionManager.touchActivity();
      return { ok: true, unlocked: sessionManager.isUnlocked(), touched };
    },
  };

  // Cache writes replace a snapshot. Keep sync, edits and new credentials ordered.
  let writes = Promise.resolve();
  function serialize(work) {
    const result = writes.then(work);
    writes = result.catch(() => {});
    return result;
  }
  const mutating = new Set(['hirz:signIn', 'hirz:signInWithGoogle', 'hirz:signInCode', 'hirz:cancelSignIn', 'hirz:signOut', 'hirz:syncVault',
    'hirz:saveItem', 'hirz:moveItem', 'hirz:trashItem', 'hirz:restoreItem', 'hirz:createFolder', 'hirz:confirmPendingSave', 'hirz:enrollNativeBiometric', 'hirz:enrollBiometric',
    'hirz:disableBiometric', 'hirz:resolvePending', 'hirz:unlockVault', 'hirz:unlockInline', 'hirz:unlockWithBiometric']);

  async function verifyPasskey(cache, password, active, signal) {
    const { header, biometric, nameEnvelope } = cache;
    const previous = sessionManager.isUnlocked() ? sessionManager.getSession() : null;
    const epoch = lockEpoch;
    let secret;
    try {
      if (!password) {
        if (biometric?.provider !== 'native') return false;
        const prefs = await ensurePrefsLoaded();
        if (!active() || epoch !== lockEpoch) return false;
        const result = await nativeUnlock(header.vaultId, prefs, signal);
        if (!result?.ok || typeof result.secret !== 'string') return false;
        secret = result.secret;
      }
      const current = await storage.loadVaultCache();
      if (!active() || epoch !== lockEpoch || !sameHeader(header, current?.header) ||
          (secret && current.biometric?.credentialId !== biometric.credentialId) ||
          (await ensurePrefsLoaded()).passkeysEnabled === false) return false;
      if (previous) {
        const temp = password ? await unlockSession(password, header)
          : await unlockSessionWithPasskey(secret, header, biometric.envelope);
        lockSession(temp);
        return previous === sessionManager.getSession();
      }
      if (sessionManager.isUnlocked()) return false;
      const valid = () => active() && epoch === lockEpoch && !sessionManager.isUnlocked();
      if (password) await sessionManager.unlock(password, header, nameEnvelope, valid);
      else await sessionManager.unlockWithPasskey(secret, header, biometric.envelope, nameEnvelope, valid);
      return true;
    } catch { return false; }
    finally { secret = undefined; }
  }

  const connectPasskey = passkeyPorts({
    preferences: ensurePrefsLoaded, storage, sessions: sessionManager, available: checkNativeAvailability,
    verify: verifyPasskey, serialize,
    lock: () => lockForTransition('manual'),
    sync: () => {
      // A page of the extension that is open shows the new passkey too.
      void globalThis.chrome?.runtime?.sendMessage?.({ action: 'hirz:refresh' })?.catch(() => {});
      void serialize(() => handlers['hirz:syncVault']());
    },
  }, globalThis.chrome?.runtime);

  async function handleMessage(message, sender) {
    const action = message?.action;
    if (typeof action !== 'string' || !Object.hasOwn(handlers, action)) {
      return { ok: false, errorKey: 'error.unsupportedAction' };
    }
    const runtimeId = globalThis.chrome?.runtime?.id;
    const extensionOrigin = typeof globalThis.chrome?.runtime?.getURL === 'function'
      ? globalThis.chrome.runtime.getURL('')
      : '';
    const isExtensionPage = Boolean(
      extensionOrigin &&
      typeof sender?.url === 'string' &&
      sender.url.startsWith(extensionOrigin) &&
      (!runtimeId || sender.id === runtimeId),
    );
    const isContentScript = Boolean(sender?.tab) && !isExtensionPage;
    if (isContentScript && !CONTENT_ALLOWED_ACTIONS.has(action)) {
      return { ok: false, errorKey: 'error.unsupportedAction' };
    }
    if (['hirz:lockVault', 'hirz:signOut', 'hirz:disableBiometric'].includes(action)) {
      lockEpoch++;
      nativePrompt?.abort();
    }
    if (mutating.has(action)) return serialize(async () => {
      const result = await handlers[action](message, sender);
      if (!isContentScript && result.errorKey === 'error.pendingRebuild') {
        const state = await buildState();
        return { ...result, state, pending: state.pending };
      }
      return result;
    });
    return handlers[action](message, sender);
  }

  async function handleAlarm(alarm) {
    if (alarm?.name === CLIPBOARD_CLEAR_ALARM) {
      await clearClipboardIfDirty();
      return true;
    }
    const locked = await sessionManager.handleAlarm(alarm);
    if (locked) {
      clearPendingSave();
      await clearClipboardIfDirty();
    }
    return locked;
  }

  return {
    handleMessage,
    connectPasskey,
    handleAlarm,
    handleTabRemoved: tabId => clearPendingSave(tabId),
    handleWindowRemoved: async windowId => {
      for (const [req, entry] of pendingBiometricBridges.entries()) {
        if (entry.windowId === windowId) {
          entry.windowId = undefined;
          entry.resolve({ ok: false, errorKey: 'passkey.canceled' });
        }
      }
      // The browser can keep running in the background after its last window closes. The vault must not.
      const left = await globalThis.chrome?.windows?.getAll?.();
      if (left?.length === 0) await lockForTransition('manual');
    },
    ensurePrefsLoaded,
    isUnlocked: () => sessionManager.isUnlocked(),
    setPendingFillForTab: setPendingFill,
    isClipboardDirty: () => clipboardDirty,
    getPendingSaveCount: () => pendingSavesByTab.size,
  };
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  const sessionManager = createSessionManager();
  const shared = createSharedStore({ projectId: firebaseOptions?.projectId, openVaultId: () => sessionManager.getStatus().vaultId });
  // Each account has its own sign-in. The pages tell which one is in use.
  let firebase;
  let scope = '';
  const ready = shared.account().then(account => { scope = account?.scope ?? ''; }).catch(() => {});
  const controller = createBackgroundController({
    sessionManager, appVault,
    getFirebase: () => firebase ??= createExtensionFirebase(firebaseOptions, useEmulators, scope),
    storage: { ...shared, loadPrefs, savePrefs },
  });

  // The settings of the vault in use count, also when a page of the app changes them.
  async function followVaultSettings() {
    const minutes = Number((await shared.profileInUse())?.settings?.autolock ?? 5);
    if ((await controller.ensurePrefsLoaded()).autoLockMinutes !== minutes) {
      await controller.handleMessage({ action: 'hirz:setAutoLockMinutes', minutes }, { id: chrome.runtime.id });
    }
  }
  if (typeof BroadcastChannel === 'function') {
    new BroadcastChannel('hirz-vault-settings').addEventListener('message', () => void followVaultSettings().catch(() => {}));
  }

  const pageActions = {
    async 'hirz:prepareStore'() {
      await shared.prepare();
      return { ok: true };
    },
    async 'hirz:useAccount'({ account }) {
      if (await shared.useAccount(account)) {
        scope = account?.scope ?? '';
        const old = firebase;
        firebase = undefined;
        await sessionManager.lock('account_changed');
        await old?.close().catch(() => {});
      }
      return { ok: true };
    },
    async 'hirz:useVault'({ profileId }) {
      await shared.useVault(profileId);
      await followVaultSettings();
      return { ok: true };
    },
    async 'hirz:vaultShown'() {
      await shared.keepOpenVault();
      await followVaultSettings();
      return { ok: true };
    },
  };

  chrome.runtime.onConnect?.addListener(controller.connectPasskey);

  chrome.runtime.onInstalled?.addListener(() => {
    void controller.ensurePrefsLoaded().then(prefs => installMenus(chrome.contextMenus, prefs.language)).catch(() => {});
  });

  chrome.runtime.onStartup?.addListener(() => {
    void controller.ensurePrefsLoaded().catch(() => {});
  });

  chrome.alarms?.onAlarm?.addListener(alarm => {
    void controller.handleAlarm(alarm).catch(() => {});
  });

  chrome.tabs?.onRemoved?.addListener(tabId => {
    controller.handleTabRemoved(tabId);
  });

  chrome.windows?.onRemoved?.addListener(windowId => {
    void controller.handleWindowRemoved(windowId).catch(() => {});
  });

  chrome.commands?.onCommand?.addListener(command => {
    void dispatchCommand(chrome.tabs, command).catch(() => {});
  });

  chrome.contextMenus?.onClicked.addListener((info, tab) => {
    void dispatchCommand(chrome.tabs, info, tab).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) {
      return false;
    }
    const own = sender.url?.startsWith(chrome.runtime.getURL(''));
    if (own && ['hirz:touchActivity', 'hirz:itemsChanged'].includes(message?.action)) {
      // The other pages hear of it too, so a page that is only open in the background does not lock the vault.
      void chrome.runtime.sendMessage({ action: message.action === 'hirz:touchActivity' ? 'hirz:active' : 'hirz:refresh',
        from: message.page }).catch(() => {});
      if (message.action === 'hirz:itemsChanged') return false;
    }
    const work = own && Object.hasOwn(pageActions, message?.action) ? pageActions[message.action](message)
      : ready.then(() => controller.handleMessage(message, sender));
    work
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, errorKey: mapErrorKey(error, 'error.generic') }));
    return true;
  });
}
