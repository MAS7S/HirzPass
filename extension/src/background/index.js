import { credentialFeedback, isRevokedSession } from '../../../web/src/auth-feedback.js';
import { VaultUiError } from '../../../web/src/errors.js';
import { sameHeader } from '../../../web/src/storage/vault-store.js';
import {
  ALLOWED_SECRET_FIELDS,
  lockSession,
  mapCryptoErrorKey,
  openRecordField,
  openRecordSummary,
  unlockSession,
  wrapPasskey,
} from '../core/crypto.js';
import { googleClientId } from '../core/config.js';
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

function createDefaultFirebaseGetter() {
  let instance = null;
  return () => {
    if (!instance) instance = createExtensionFirebase();
    return instance;
  };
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

export function createBackgroundController({
  getFirebase = createDefaultFirebaseGetter(),
  storage = {
    loadVaultCache,
    saveVaultCache,
    clearVaultCache,
    saveBiometricEnrollment,
    clearBiometricEnrollment,
    loadPrefs,
    savePrefs,
  },
  sessionManager = createSessionManager(),
  cryptoOps = { openRecordSummary, openRecordField, wrapPasskey, unlockSession, lockSession },
  launchGoogleAuth = () => launchGoogleOAuthIdToken(),
} = {}) {
  let prefsReadyPromise = null;
  let syncInFlight = null;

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

  async function buildState(userOverride) {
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
    const cache = await storage.loadVaultCache();
    const sessionStatus = sessionManager.getStatus();
    return {
      signedIn: Boolean(user),
      email: user?.email ?? cache?.account?.email ?? '',
      uid: user?.uid ?? cache?.account?.uid ?? '',
      hasCachedVault: Boolean(cache?.header),
      vaultId: cache?.header?.vaultId ?? null,
      vaultName: sessionStatus.vaultName,
      recordCount: sessionStatus.unlocked ? (cache?.records?.length ?? 0) : null,
      biometricEnabled: Boolean(
        cache?.biometric && cache?.header && cache.biometric.vaultId === cache.header.vaultId,
      ),
      lastSyncAt: cache?.account?.lastSyncAt ?? 0,
      unlocked: sessionStatus.unlocked,
      lockReason: sessionStatus.lockReason,
      autoLockMinutes: prefs.autoLockMinutes,
      language: prefs.language,
      theme: prefs.theme,
    };
  }

  async function syncVaultForUser(user) {
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      const fb = getFirebase();
      const cache = await storage.loadVaultCache();
      const { header, nameEnvelope } = await fb.getVault(user.uid);
      const accountIdentity = fb.identity(user);

      if (!header) {
        await sessionManager.lock('no_vault');
        await storage.saveVaultCache({
          account: {
            uid: user.uid,
            email: user.email ?? '',
            cloud: accountIdentity,
            lastSyncAt: Date.now(),
          },
          header: null,
          nameEnvelope: null,
          cursor: null,
          records: [],
          biometric: null,
        });
        return { header: null };
      }

      const isSameVault = Boolean(
        cache &&
        cache.account?.cloud === accountIdentity &&
        sameHeader(cache.header, header),
      );

      if (!isSameVault) {
        await sessionManager.checkHeaderConsistency(header);
      }

      let cursor = isSameVault ? (cache.cursor ?? null) : null;
      const recordsMap = new Map(
        isSameVault ? (cache.records ?? []).map(row => [row.id, row]) : [],
      );

      for await (const page of fb.pull(user.uid, cursor)) {
        for (const frame of page) {
          recordsMap.set(frame.id, frame);
        }
        const tailCursor = page.at(-1)?.updatedAt ?? null;
        if (isNewerCursor(tailCursor, cursor)) {
          cursor = tailCursor;
        }
      }

      await storage.saveVaultCache({
        account: {
          uid: user.uid,
          email: user.email ?? '',
          cloud: accountIdentity,
          lastSyncAt: Date.now(),
        },
        header,
        nameEnvelope: nameEnvelope ?? null,
        cursor,
        records: [...recordsMap.values()],
        biometric: isSameVault ? (cache.biometric ?? null) : null,
      });

      return { header };
    })().finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  }

  async function verifyApprovedAccess(fb, user) {
    try {
      const result = await fb.access(user);
      if (!result?.approved) {
        await sessionManager.lock('access_denied');
        await fb.signOut(user).catch(() => {});
        await storage.clearVaultCache();
        throw new VaultUiError('access.pending');
      }
      return result;
    } catch (error) {
      if (isRevokedSession(error?.code)) {
        await sessionManager.lock('session_revoked');
        await fb.signOut(user).catch(() => {});
        await storage.clearVaultCache();
        throw new VaultUiError('access.required');
      }
      throw error;
    }
  }

  const handlers = {
    async 'hirz:getState'() {
      return { ok: true, state: await buildState() };
    },

    async 'hirz:signIn'(payload) {
      await ensurePrefsLoaded();
      const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (!email || !password) {
        return { ok: false, errorKey: 'error.syncCredentials' };
      }

      try {
        const fb = getFirebase();
        const { user } = await fb.signInWithPassword(email, password);
        if (!user.emailVerified) {
          await fb.verifyEmail(user).catch(() => {});
          await fb.signOut(user).catch(() => {});
          return { ok: false, errorKey: 'access.verificationSent' };
        }
        const accessResult = await fb.access(user);
        if (!accessResult?.approved) {
          await fb.signOut(user).catch(() => {});
          return { ok: false, errorKey: 'access.pending' };
        }
        await syncVaultForUser(user);
        return { ok: true, state: await buildState(user) };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'access.emailFailed') };
      }
    },

    async 'hirz:signInWithGoogle'() {
      await ensurePrefsLoaded();
      try {
        const idToken = await launchGoogleAuth();
        const fb = getFirebase();
        const { user } = await fb.signInWithGoogleToken(idToken);
        if (!user.emailVerified) {
          await fb.verifyEmail(user).catch(() => {});
          await fb.signOut(user).catch(() => {});
          return { ok: false, errorKey: 'access.verificationSent' };
        }
        const accessResult = await fb.access(user);
        if (!accessResult?.approved) {
          await fb.signOut(user).catch(() => {});
          return { ok: false, errorKey: 'access.pending' };
        }
        await syncVaultForUser(user);
        return { ok: true, state: await buildState(user) };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'access.googleFailed') };
      }
    },

    async 'hirz:signOut'() {
      await sessionManager.lock('signout');
      try {
        const fb = getFirebase();
        await fb.signOut().catch(() => {});
      } catch {
        // Firebase may be unconfigured in local tests.
      }
      await storage.clearVaultCache();
      return { ok: true, state: await buildState(null) };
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
        if (typeof storage.clearBiometricEnrollment === 'function') {
          await storage.clearBiometricEnrollment();
        } else {
          const cache = await storage.loadVaultCache();
          if (cache) {
            await storage.saveVaultCache({ ...cache, biometric: null });
          }
        }
        await sessionManager.touchActivity();
        return { ok: true, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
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
        const cache = await storage.loadVaultCache();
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
        return { ok: false, errorKey: mapErrorKey(error, 'passkey.failed') };
      }
    },

    async 'hirz:listItems'() {
      if (!sessionManager.isUnlocked()) {
        return { ok: false, errorKey: 'error.locked' };
      }
      try {
        const session = sessionManager.getSession();
        const cache = await storage.loadVaultCache();
        const items = [];
        for (const row of cache?.records ?? []) {
          const summary = cryptoOps.openRecordSummary(session, row.id, row.envelope);
          if (!summary || summary.trashed || summary.type !== 'password') continue;
          items.push(summary);
        }
        items.sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.title.localeCompare(b.title));
        await sessionManager.touchActivity();
        return { ok: true, items };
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
        const cache = await storage.loadVaultCache();
        const row = (cache?.records ?? []).find(entry => entry.id === id);
        if (!row) {
          return { ok: false, errorKey: 'error.missingLocal' };
        }
        const value = cryptoOps.openRecordField(session, row.id, row.envelope, field);
        await sessionManager.touchActivity();
        return { ok: true, value };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.passwordUnavailable') };
      }
    },

    async 'hirz:setAutoLockMinutes'(payload) {
      const minutes = Number(payload?.minutes);
      if (!ALLOWED_AUTO_LOCK_MINUTES.includes(minutes)) {
        return { ok: false, errorKey: 'error.inputLength' };
      }
      try {
        const prefs = await ensurePrefsLoaded();
        await sessionManager.setAutoLockMinutes(minutes);
        await storage.savePrefs({ ...prefs, autoLockMinutes: minutes });
        return { ok: true, autoLockMinutes: minutes, state: await buildState() };
      } catch (error) {
        return { ok: false, errorKey: mapErrorKey(error, 'error.generic') };
      }
    },

    async 'hirz:touchActivity'() {
      const touched = await sessionManager.touchActivity();
      return { ok: true, unlocked: sessionManager.isUnlocked(), touched };
    },
  };

  async function handleMessage(message) {
    const action = message?.action;
    if (typeof action !== 'string' || !Object.hasOwn(handlers, action)) {
      return { ok: false, errorKey: 'error.unsupportedAction' };
    }
    return handlers[action](message);
  }

  return {
    handleMessage,
    handleAlarm: alarm => sessionManager.handleAlarm(alarm),
    ensurePrefsLoaded,
  };
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  const controller = createBackgroundController();

  chrome.runtime.onInstalled?.addListener(() => {
    void controller.ensurePrefsLoaded().catch(() => {});
  });

  chrome.runtime.onStartup?.addListener(() => {
    void controller.ensurePrefsLoaded().catch(() => {});
  });

  chrome.alarms?.onAlarm?.addListener(alarm => {
    void controller.handleAlarm(alarm).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) {
      return false;
    }
    controller.handleMessage(message)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, errorKey: mapErrorKey(error, 'error.generic') }));
    return true;
  });
}
