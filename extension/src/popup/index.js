import {
  detectBiometricPrfSupport,
  enrollWebAuthnPrf,
  mapWebAuthnErrorKey,
  unlockWithWebAuthnPrf,
} from './biometric.js';
import { formatAccountCount, formatSyncTime, normalizeLanguage, translate } from './i18n.js';
import { loadPopupPrefs, savePopupPrefs, sendBackgroundMessage } from './rpc.js';

const ACTIVITY_THROTTLE_MS = 15_000;
const ALLOWED_AUTO_LOCK_SET = new Set([1, 5, 15, 30]);
const THEME_CYCLE = ['system', 'light', 'dark'];

const state = {
  appState: null,
  items: [],
  lang: 'en',
  theme: 'system',
  biometricSupported: false,
  busy: false,
  lastActivityPingAt: 0,
  toastTimer: null,
};

const els = {};

function $(id) {
  return document.getElementById(id);
}

function t(key, vars) {
  return translate(state.lang, key, vars);
}

function collectElements() {
  els.headerTitle = $('header-title');
  els.headerCount = $('header-count');
  els.btnHeaderSync = $('btn-header-sync');
  els.btnHeaderLock = $('btn-header-lock');
  els.labelHeaderLock = $('label-header-lock');
  els.btnLang = $('btn-lang');
  els.btnTheme = $('btn-theme');
  els.iconThemeSystem = $('icon-theme-system');
  els.iconThemeLight = $('icon-theme-light');
  els.iconThemeDark = $('icon-theme-dark');

  els.viewSignIn = $('view-signin');
  els.signinTitle = $('signin-title');
  els.signinDesc = $('signin-desc');
  els.signinBanner = $('signin-banner');
  els.btnGoogleSignin = $('btn-google-signin');
  els.labelGoogleSignin = $('label-google-signin');
  els.labelSigninOr = $('label-signin-or');
  els.signinForm = $('signin-form');
  els.labelSigninEmail = $('label-signin-email');
  els.signinEmail = $('signin-email');
  els.labelSigninPassword = $('label-signin-password');
  els.signinPassword = $('signin-password');
  els.toggleSigninPassword = $('toggle-signin-password');
  els.btnSigninSubmit = $('btn-signin-submit');

  els.viewUnlock = $('view-unlock');
  els.unlockEmail = $('unlock-email');
  els.unlockTitle = $('unlock-title');
  els.unlockDesc = $('unlock-desc');
  els.unlockNotice = $('unlock-notice');
  els.unlockError = $('unlock-error');
  els.unlockSyncStatus = $('unlock-sync-status');
  els.btnUnlockSync = $('btn-unlock-sync');
  els.biometricUnlockWrap = $('biometric-unlock-wrap');
  els.btnBiometricUnlock = $('btn-biometric-unlock');
  els.labelBiometricUnlock = $('label-biometric-unlock');
  els.labelUnlockOr = $('label-unlock-or');
  els.unlockForm = $('unlock-form');
  els.labelMasterPassword = $('label-master-password');
  els.unlockMaster = $('unlock-master');
  els.toggleMasterPassword = $('toggle-master-password');
  els.btnUnlockSubmit = $('btn-unlock-submit');
  els.labelUnlockAutolock = $('label-unlock-autolock');
  els.unlockAutolock = $('unlock-autolock');
  els.btnUnlockSignout = $('btn-unlock-signout');

  els.viewVault = $('view-vault');
  els.vaultSearch = $('vault-search');
  els.vaultResultsMeta = $('vault-results-meta');
  els.vaultBanner = $('vault-banner');
  els.vaultList = $('vault-list');
  els.vaultEmpty = $('vault-empty');
  els.emptyTitle = $('empty-title');
  els.emptyDesc = $('empty-desc');
  els.biometricBar = $('biometric-bar');
  els.btnBiometricEnable = $('btn-biometric-enable');
  els.biometricActiveRow = $('biometric-active-row');
  els.labelBiometricActive = $('label-biometric-active');
  els.btnBiometricDisable = $('btn-biometric-disable');
  els.biometricEnrollForm = $('biometric-enroll-form');
  els.labelBiometricMaster = $('label-biometric-master');
  els.biometricEnrollMaster = $('biometric-enroll-master');
  els.btnBiometricConfirm = $('btn-biometric-confirm');
  els.btnBiometricCancel = $('btn-biometric-cancel');
  els.labelVaultAutolock = $('label-vault-autolock');
  els.vaultAutolock = $('vault-autolock');
  els.btnVaultSignout = $('btn-vault-signout');

  els.toastRegion = $('toast-region');
  els.rowTemplate = $('account-row-template');
}

function clearVaultMemory() {
  state.items.length = 0;
  state.items = [];
  if (els.vaultList) {
    els.vaultList.replaceChildren();
  }
  if (els.vaultSearch) {
    els.vaultSearch.value = '';
  }
}

function clearSensitiveUiState() {
  clearVaultMemory();
  if (els.signinPassword) {
    els.signinPassword.value = '';
    setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, false);
  }
  if (els.unlockMaster) {
    els.unlockMaster.value = '';
    setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, false);
  }
  if (els.biometricEnrollMaster) {
    els.biometricEnrollMaster.value = '';
  }
  if (els.biometricEnrollForm) {
    els.biometricEnrollForm.hidden = true;
  }
}

function setBanner(el, message, variant = 'error') {
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'banner';
    return;
  }
  el.textContent = message;
  el.className = `banner banner-${variant}`;
  if (el === els.vaultBanner) {
    el.classList.add('banner-inline');
  }
  el.hidden = false;
}

function showToast(message, isError = false) {
  if (!els.toastRegion || !message) return;
  clearTimeout(state.toastTimer);
  els.toastRegion.textContent = message;
  els.toastRegion.classList.toggle('is-error', isError);
  els.toastRegion.hidden = false;
  state.toastTimer = setTimeout(() => {
    els.toastRegion.hidden = true;
    els.toastRegion.textContent = '';
  }, 2000);
}

function setPasswordVisibility(input, button, visible) {
  if (!input || !button) return;
  input.type = visible ? 'text' : 'password';
  button.setAttribute('aria-pressed', visible ? 'true' : 'false');
  const label = visible ? t('action.hide') : t('action.show');
  button.setAttribute('aria-label', label);
  button.title = label;
  const openIcon = button.querySelector('.eye-open');
  const closedIcon = button.querySelector('.eye-closed');
  if (openIcon) openIcon.hidden = visible;
  if (closedIcon) closedIcon.hidden = !visible;
}

function resolveEffectiveTheme(theme) {
  if (theme === 'dark' || theme === 'light') return theme;
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
}

function applyTheme(theme) {
  state.theme = THEME_CYCLE.includes(theme) ? theme : 'system';
  const effective = resolveEffectiveTheme(state.theme);
  if (effective === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }

  if (els.iconThemeSystem) els.iconThemeSystem.hidden = state.theme !== 'system';
  if (els.iconThemeLight) els.iconThemeLight.hidden = state.theme !== 'light';
  if (els.iconThemeDark) els.iconThemeDark.hidden = state.theme !== 'dark';

  const label = t(`settings.theme.${state.theme}`);
  if (els.btnTheme) {
    els.btnTheme.setAttribute('aria-label', label);
    els.btnTheme.title = label;
  }
}

function applyLanguage(lang) {
  state.lang = normalizeLanguage(lang);
  document.documentElement.lang = state.lang;
  document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
  document.title = t('app.name');

  els.btnLang.textContent = state.lang === 'ar' ? 'EN' : 'AR';
  els.btnLang.setAttribute('aria-label', t('settings.languageToggle'));
  els.btnLang.title = t('settings.languageToggle');

  els.labelHeaderLock.textContent = t('vault.lock');
  els.btnHeaderLock.setAttribute('aria-label', t('vault.lockLabel'));
  els.btnHeaderLock.title = t('vault.lockLabel');
  els.btnHeaderSync.setAttribute('aria-label', t('vault.syncLabel'));
  els.btnHeaderSync.title = t('vault.syncLabel');

  els.signinTitle.textContent = t('auth.title');
  els.signinDesc.textContent = t('auth.description');
  els.labelGoogleSignin.textContent = t('auth.google');
  els.labelSigninOr.textContent = t('auth.or');
  els.labelSigninEmail.textContent = t('auth.email');
  els.signinEmail.placeholder = t('auth.emailPlaceholder');
  els.labelSigninPassword.textContent = t('auth.password');
  els.btnSigninSubmit.textContent = t('auth.submit');

  els.unlockTitle.textContent = t('unlock.title');
  els.unlockDesc.textContent = t('unlock.description');
  els.labelBiometricUnlock.textContent = t('unlock.biometricBtn');
  els.labelUnlockOr.textContent = t('auth.or');
  els.labelMasterPassword.textContent = t('unlock.master');
  els.btnUnlockSubmit.textContent = t('unlock.submit');
  els.btnUnlockSync.textContent = t('unlock.syncNow');
  els.labelUnlockAutolock.textContent = t('settings.autolock');
  els.btnUnlockSignout.textContent = t('unlock.signOut');

  els.vaultSearch.placeholder = t('vault.searchPlaceholder');
  els.vaultSearch.setAttribute('aria-label', t('vault.searchLabel'));
  els.btnBiometricEnable.textContent = t('unlock.biometricEnable');
  els.labelBiometricActive.textContent = t('unlock.biometricEnabled');
  els.btnBiometricDisable.textContent = t('unlock.biometricDisable');
  els.labelBiometricMaster.textContent = t('unlock.biometricConfirmLabel');
  els.btnBiometricConfirm.textContent = t('unlock.biometricConfirmBtn');
  els.btnBiometricCancel.textContent = t('unlock.biometricCancelBtn');
  els.labelVaultAutolock.textContent = t('settings.autolock');
  els.btnVaultSignout.textContent = t('unlock.signOut');

  updateAutoLockOptionLabels(els.unlockAutolock);
  updateAutoLockOptionLabels(els.vaultAutolock);

  setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, els.signinPassword.type === 'text');
  setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, els.unlockMaster.type === 'text');
  applyTheme(state.theme);
}

function updateAutoLockOptionLabels(select) {
  if (!select) return;
  for (const option of select.options) {
    const minutes = Number(option.value);
    if (ALLOWED_AUTO_LOCK_SET.has(minutes)) {
      option.textContent = t('settings.minutes', { count: minutes });
    }
  }
}

function setBusy(busy, mode = '') {
  state.busy = busy;
  const controls = [
    els.btnHeaderSync,
    els.btnHeaderLock,
    els.btnGoogleSignin,
    els.signinEmail,
    els.signinPassword,
    els.toggleSigninPassword,
    els.btnSigninSubmit,
    els.unlockMaster,
    els.toggleMasterPassword,
    els.btnUnlockSubmit,
    els.btnUnlockSync,
    els.btnBiometricUnlock,
    els.unlockAutolock,
    els.btnUnlockSignout,
    els.vaultSearch,
    els.btnBiometricEnable,
    els.btnBiometricDisable,
    els.biometricEnrollMaster,
    els.btnBiometricConfirm,
    els.btnBiometricCancel,
    els.vaultAutolock,
    els.btnVaultSignout,
  ];
  for (const control of controls) {
    if (control) control.disabled = busy;
  }

  els.btnHeaderSync.classList.toggle('is-spinning', busy && mode === 'sync');
  els.labelGoogleSignin.textContent = busy && mode === 'google' ? t('auth.googleBusy') : t('auth.google');
  els.btnSigninSubmit.textContent = busy && mode === 'signin' ? t('auth.signingIn') : t('auth.submit');
  els.labelBiometricUnlock.textContent = busy && mode === 'biometric' ? t('unlock.biometricBusy') : t('unlock.biometricBtn');
  els.btnBiometricConfirm.textContent = busy && mode === 'biometric-enroll'
    ? t('unlock.biometricEnabling')
    : t('unlock.biometricConfirmBtn');
  els.btnUnlockSubmit.textContent = busy && mode === 'unlock' ? t('unlock.unlocking') : t('unlock.submit');
  els.btnUnlockSync.textContent = busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow');
}

function extractHost(item) {
  const raw = (item?.url || item?.websites?.[0] || '').trim();
  if (!raw) return '';
  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
    const parsed = new URL(hasScheme ? raw : `https://${raw}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname || '';
  } catch {
    return raw.replace(/^https?:\/\//i, '').split('/')[0];
  }
}

function getInitial(title, host) {
  const source = (title || host || '?').trim();
  if (!source) return '?';
  const [first] = Array.from(source);
  return first ? first.toUpperCase() : '?';
}

function matchesQuery(item, needle) {
  if (!needle) return true;
  const fields = [item.title, item.username, item.url, ...(item.websites ?? [])];
  return fields.some(val => typeof val === 'string' && val.toLowerCase().includes(needle));
}

function markButtonCopied(button) {
  if (!button) return;
  const defaultIcon = button.querySelector('.icon-default');
  const checkIcon = button.querySelector('.icon-check');
  button.classList.add('is-copied');
  if (defaultIcon) defaultIcon.hidden = true;
  if (checkIcon) checkIcon.hidden = false;

  clearTimeout(button._copyTimer);
  button._copyTimer = setTimeout(() => {
    button.classList.remove('is-copied');
    if (defaultIcon) defaultIcon.hidden = false;
    if (checkIcon) checkIcon.hidden = true;
  }, 1800);
}

async function handleCopyField(item, field, button) {
  if (state.busy) return;
  button.disabled = true;
  try {
    const res = await sendBackgroundMessage('hirz:getItemField', { id: item.id, field });
    if (!res.ok) {
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'error.copy'), true);
      return;
    }

    let secret = typeof res.value === 'string' ? res.value : '';
    if (!secret) {
      secret = '';
      showToast(t('clipboard.emptyText'), true);
      return;
    }

    try {
      await navigator.clipboard.writeText(secret);
      secret = '';
      markButtonCopied(button);
      const fieldLabel = t(field === 'username' ? 'field.username' : 'field.password');
      showToast(`${t('vault.copied')} · ${fieldLabel}`);
    } catch {
      secret = '';
      showToast(t('error.copy'), true);
    }
  } finally {
    if (field === 'username') {
      button.disabled = !item.username;
    } else {
      button.disabled = false;
    }
  }
}

function buildAccountCard(item) {
  const fragment = els.rowTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.account-card');
  const initialEl = fragment.querySelector('.account-initial');
  const favEl = fragment.querySelector('.account-fav');
  const titleEl = fragment.querySelector('.account-title');
  const hostEl = fragment.querySelector('.account-host');
  const sepEl = fragment.querySelector('.account-sep');
  const userEl = fragment.querySelector('.account-user');
  const copyUserBtn = fragment.querySelector('.copy-user-btn');
  const copyPassBtn = fragment.querySelector('.copy-pass-btn');

  const host = extractHost(item);
  initialEl.textContent = getInitial(item.title, host);
  if (item.favorite) {
    favEl.hidden = false;
    favEl.setAttribute('aria-label', t('vault.favorite'));
    card.classList.add('is-favorite');
  }

  titleEl.textContent = item.title;
  hostEl.textContent = host;
  hostEl.hidden = !host;

  userEl.textContent = item.username || '';
  userEl.hidden = !item.username;
  sepEl.hidden = !(host && item.username);

  const userLabel = item.username ? t('vault.copyUser') : t('vault.noUsername');
  copyUserBtn.setAttribute('aria-label', `${userLabel}: ${item.title}`);
  copyUserBtn.title = userLabel;
  copyUserBtn.disabled = !item.username;
  copyUserBtn.addEventListener('click', () => {
    void handleCopyField(item, 'username', copyUserBtn);
  });

  const passLabel = t('vault.copyPass');
  copyPassBtn.setAttribute('aria-label', `${passLabel}: ${item.title}`);
  copyPassBtn.title = passLabel;
  copyPassBtn.addEventListener('click', () => {
    void handleCopyField(item, 'password', copyPassBtn);
  });

  return fragment;
}

function renderVaultList() {
  const needle = els.vaultSearch.value.trim().toLowerCase();
  const filtered = state.items.filter(item => matchesQuery(item, needle));
  const total = state.items.length;

  els.headerCount.textContent = String(total);
  els.headerCount.hidden = false;

  if (needle) {
    els.vaultResultsMeta.textContent = t('vault.filteredCount', { shown: filtered.length, total });
  } else {
    els.vaultResultsMeta.textContent = formatAccountCount(state.lang, total);
  }

  els.vaultList.replaceChildren();
  if (filtered.length === 0) {
    els.vaultEmpty.hidden = false;
    if (total === 0) {
      els.emptyTitle.textContent = t('vault.emptyTitle');
      els.emptyDesc.textContent = t('vault.emptyDescription');
    } else {
      els.emptyTitle.textContent = t('vault.noMatchTitle');
      els.emptyDesc.textContent = t('vault.noMatchDescription');
    }
    return;
  }

  els.vaultEmpty.hidden = true;
  const batch = document.createDocumentFragment();
  for (const item of filtered) {
    batch.appendChild(buildAccountCard(item));
  }
  els.vaultList.appendChild(batch);
}

function renderState(nextState) {
  state.appState = nextState ?? {
    signedIn: false,
    unlocked: false,
    autoLockMinutes: 5,
  };

  const { signedIn, unlocked } = state.appState;
  els.viewSignIn.hidden = signedIn;
  els.viewUnlock.hidden = !signedIn || unlocked;
  els.viewVault.hidden = !signedIn || !unlocked;

  els.btnHeaderSync.hidden = !signedIn;
  els.btnHeaderLock.hidden = !signedIn || !unlocked;
  els.headerCount.hidden = !signedIn || !unlocked;

  if (signedIn && unlocked) {
    els.headerTitle.textContent = state.appState.vaultName || t('app.name');
    const minutes = String(state.appState.autoLockMinutes || 5);
    els.vaultAutolock.value = ALLOWED_AUTO_LOCK_SET.has(Number(minutes)) ? minutes : '5';

    const canBiometrics = state.biometricSupported;
    const bioEnabled = Boolean(state.appState.biometricEnabled);
    els.biometricBar.hidden = !canBiometrics;
    els.btnBiometricEnable.hidden = !canBiometrics || bioEnabled;
    els.biometricActiveRow.hidden = !canBiometrics || !bioEnabled;
    if (!canBiometrics || bioEnabled) {
      els.biometricEnrollForm.hidden = true;
      els.biometricEnrollMaster.value = '';
    }

    renderVaultList();
  } else if (signedIn) {
    clearVaultMemory();
    els.headerTitle.textContent = t('app.name');
    els.unlockEmail.textContent = state.appState.email || '';
    els.biometricBar.hidden = true;

    const minutes = String(state.appState.autoLockMinutes || 5);
    els.unlockAutolock.value = ALLOWED_AUTO_LOCK_SET.has(Number(minutes)) ? minutes : '5';

    if (!state.appState.hasCachedVault) {
      els.unlockSyncStatus.textContent = t('unlock.syncNeeded');
    } else if (state.appState.lastSyncAt > 0) {
      els.unlockSyncStatus.textContent = t('unlock.cachedStatus', {
        time: formatSyncTime(state.lang, state.appState.lastSyncAt),
      });
    } else {
      els.unlockSyncStatus.textContent = t('unlock.cachedNoTime');
    }

    els.biometricUnlockWrap.hidden = !(
      state.biometricSupported &&
      state.appState.biometricEnabled &&
      state.appState.hasCachedVault
    );

    const reason = state.appState.lockReason;
    if (reason === 'autolock' || reason === 'timeout') {
      setBanner(els.unlockNotice, t('unlock.idleNotice'), 'info');
    } else if (reason === 'header_rotated') {
      setBanner(els.unlockNotice, t('unlock.rotatedNotice'), 'info');
    } else {
      setBanner(els.unlockNotice, '', 'info');
    }
  } else {
    clearVaultMemory();
    els.headerTitle.textContent = t('app.name');
    els.biometricUnlockWrap.hidden = true;
    els.biometricBar.hidden = true;
    setBanner(els.unlockNotice, '', 'info');
    setBanner(els.unlockError, '', 'error');
    setBanner(els.vaultBanner, '', 'error');
  }
}

async function handleBackgroundLocked() {
  clearSensitiveUiState();
  const res = await sendBackgroundMessage('hirz:getState');
  if (res.ok && res.state) {
    renderState(res.state);
  } else {
    renderState({ ...(state.appState ?? {}), unlocked: false, lockReason: 'timeout' });
  }
}

async function loadItems() {
  setBanner(els.vaultBanner, '', 'error');
  const res = await sendBackgroundMessage('hirz:listItems');
  if (!res.ok) {
    if (res.errorKey === 'error.locked') {
      await handleBackgroundLocked();
      return false;
    }
    setBanner(els.vaultBanner, t(res.errorKey || 'error.generic'), 'error');
    return false;
  }
  state.items = Array.isArray(res.items) ? res.items : [];
  renderVaultList();
  return true;
}

async function pingActivityThrottled() {
  if (!state.appState?.signedIn || !state.appState?.unlocked) return;
  const now = Date.now();
  if (now - state.lastActivityPingAt < ACTIVITY_THROTTLE_MS) return;
  state.lastActivityPingAt = now;
  const res = await sendBackgroundMessage('hirz:touchActivity');
  if (res.ok && res.unlocked === false) {
    await handleBackgroundLocked();
  }
}

async function handleSignInSubmit(event) {
  event.preventDefault();
  if (state.busy) return;

  const email = els.signinEmail.value.trim();
  const password = els.signinPassword.value;
  els.signinPassword.value = '';
  setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, false);
  setBanner(els.signinBanner, '', 'error');

  if (!email || !password) {
    setBanner(els.signinBanner, t('error.syncCredentials'), 'error');
    return;
  }

  setBusy(true, 'signin');
  try {
    const res = await sendBackgroundMessage('hirz:signIn', { email, password });
    if (!res.ok) {
      const key = res.errorKey || 'access.emailFailed';
      const variant = key === 'access.verificationSent' || key === 'access.pending' ? 'info' : 'error';
      setBanner(els.signinBanner, t(key), variant);
      return;
    }
    els.signinEmail.value = '';
    renderState(res.state);
    if (res.state?.unlocked) {
      await loadItems();
    } else {
      els.unlockMaster.focus();
    }
  } finally {
    setBusy(false);
  }
}

async function handleGoogleSignIn() {
  if (state.busy) return;
  setBanner(els.signinBanner, '', 'error');
  els.signinPassword.value = '';
  setBusy(true, 'google');
  try {
    const res = await sendBackgroundMessage('hirz:signInWithGoogle');
    if (!res.ok) {
      const key = res.errorKey || 'access.googleFailed';
      const variant = key === 'access.verificationSent' || key === 'access.pending' ? 'info' : 'error';
      setBanner(els.signinBanner, t(key), variant);
      return;
    }
    els.signinEmail.value = '';
    renderState(res.state);
    if (res.state?.unlocked) {
      await loadItems();
    } else {
      els.unlockMaster.focus();
    }
  } finally {
    setBusy(false);
  }
}

async function handleUnlockSubmit(event) {
  event.preventDefault();
  if (state.busy) return;

  const masterPassword = els.unlockMaster.value;
  els.unlockMaster.value = '';
  setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, false);
  setBanner(els.unlockError, '', 'error');

  if (!masterPassword) {
    setBanner(els.unlockError, t('error.wrongMaster'), 'error');
    els.unlockMaster.focus();
    return;
  }

  setBusy(true, 'unlock');
  try {
    const res = await sendBackgroundMessage('hirz:unlockVault', { masterPassword });
    if (!res.ok) {
      setBanner(els.unlockError, t(res.errorKey || 'error.wrongMaster'), 'error');
      els.unlockMaster.focus();
      return;
    }
    state.lastActivityPingAt = Date.now();
    renderState(res.state);
    await loadItems();
    els.vaultSearch.focus();
  } finally {
    setBusy(false);
  }
}

async function handleBiometricUnlock() {
  if (state.busy || !state.biometricSupported) return;
  setBanner(els.unlockError, '', 'error');
  setBusy(true, 'biometric');
  let prfSecret = '';
  try {
    const paramsRes = await sendBackgroundMessage('hirz:getBiometricParams');
    if (!paramsRes.ok) {
      setBanner(els.unlockError, t(paramsRes.errorKey || 'passkey.failed'), 'error');
      return;
    }
    prfSecret = await unlockWithWebAuthnPrf({
      credentialId: paramsRes.credentialId,
      salt: paramsRes.salt,
    });
    const unlockRes = await sendBackgroundMessage('hirz:unlockWithBiometric', { prfSecret });
    prfSecret = '';
    if (!unlockRes.ok) {
      setBanner(els.unlockError, t(unlockRes.errorKey || 'passkey.failed'), 'error');
      return;
    }
    state.lastActivityPingAt = Date.now();
    renderState(unlockRes.state);
    await loadItems();
    els.vaultSearch.focus();
  } catch (error) {
    prfSecret = '';
    const key = mapWebAuthnErrorKey(error);
    if (key === 'passkey.unsupported') {
      state.biometricSupported = false;
      renderState(state.appState);
    }
    setBanner(els.unlockError, t(key), 'error');
  } finally {
    prfSecret = '';
    setBusy(false);
  }
}

async function handleBiometricEnrollSubmit(event) {
  event.preventDefault();
  if (state.busy || !state.biometricSupported) return;

  const masterPassword = els.biometricEnrollMaster.value;
  els.biometricEnrollMaster.value = '';
  setBanner(els.vaultBanner, '', 'error');

  if (!masterPassword) {
    setBanner(els.vaultBanner, t('error.wrongMaster'), 'error');
    els.biometricEnrollMaster.focus();
    return;
  }

  setBusy(true, 'biometric-enroll');
  let prfSecret = '';
  try {
    const verifyRes = await sendBackgroundMessage('hirz:verifyMasterPassword', { masterPassword });
    if (!verifyRes.ok) {
      setBanner(els.vaultBanner, t(verifyRes.errorKey || 'error.wrongMaster'), 'error');
      els.biometricEnrollMaster.focus();
      return;
    }

    const enrollment = await enrollWebAuthnPrf({ email: state.appState?.email || '' });
    prfSecret = enrollment.prfSecret;
    const enrollRes = await sendBackgroundMessage('hirz:enrollBiometric', {
      masterPassword,
      credentialId: enrollment.credentialId,
      salt: enrollment.salt,
      prfSecret,
    });
    prfSecret = '';
    if (!enrollRes.ok) {
      setBanner(els.vaultBanner, t(enrollRes.errorKey || 'passkey.failed'), 'error');
      return;
    }
    els.biometricEnrollForm.hidden = true;
    renderState(enrollRes.state);
    showToast(t('unlock.biometricEnabledToast'));
  } catch (error) {
    prfSecret = '';
    const key = mapWebAuthnErrorKey(error);
    if (key === 'passkey.unsupported') {
      state.biometricSupported = false;
      els.biometricEnrollForm.hidden = true;
      renderState(state.appState);
    }
    setBanner(els.vaultBanner, t(key), 'error');
  } finally {
    prfSecret = '';
    setBusy(false);
  }
}

async function handleBiometricDisable() {
  if (state.busy) return;
  setBanner(els.vaultBanner, '', 'error');
  setBusy(true, 'biometric-disable');
  try {
    const res = await sendBackgroundMessage('hirz:disableBiometric');
    if (!res.ok) {
      setBanner(els.vaultBanner, t(res.errorKey || 'error.generic'), 'error');
      return;
    }
    renderState(res.state);
    showToast(t('unlock.biometricDisabledToast'));
  } finally {
    setBusy(false);
  }
}

async function handleSync() {
  if (state.busy) return;
  setBanner(els.unlockError, '', 'error');
  setBanner(els.vaultBanner, '', 'error');
  setBusy(true, 'sync');
  try {
    const res = await sendBackgroundMessage('hirz:syncVault');
    if (!res.ok) {
      const msg = t(res.errorKey || 'error.sync');
      if (state.appState?.unlocked) {
        setBanner(els.vaultBanner, msg, 'error');
      } else {
        setBanner(els.unlockError, msg, 'error');
      }
      return;
    }
    renderState(res.state);
    if (res.state?.unlocked) {
      await loadItems();
    }
    showToast(t('unlock.synced'));
  } finally {
    setBusy(false);
  }
}

async function handleQuickLock() {
  if (state.busy) return;
  clearSensitiveUiState();
  setBanner(els.vaultBanner, '', 'error');
  setBanner(els.unlockError, '', 'error');
  setBusy(true, 'lock');
  try {
    const res = await sendBackgroundMessage('hirz:lockVault');
    if (res.ok && res.state) {
      renderState(res.state);
      els.unlockMaster.focus();
    } else {
      await handleBackgroundLocked();
    }
  } finally {
    setBusy(false);
  }
}

async function handleSignOut() {
  if (state.busy) return;
  clearSensitiveUiState();
  setBanner(els.signinBanner, '', 'error');
  setBanner(els.unlockError, '', 'error');
  setBanner(els.vaultBanner, '', 'error');
  setBusy(true, 'signout');
  try {
    const res = await sendBackgroundMessage('hirz:signOut');
    renderState(res.ok ? res.state : { signedIn: false, unlocked: false });
    els.signinEmail.focus();
  } finally {
    setBusy(false);
  }
}

async function handleAutoLockChange(event) {
  const minutes = Number(event.target.value);
  if (!ALLOWED_AUTO_LOCK_SET.has(minutes) || state.busy) return;
  const res = await sendBackgroundMessage('hirz:setAutoLockMinutes', { minutes });
  if (res.ok && res.state) {
    state.appState = res.state;
    els.unlockAutolock.value = String(res.state.autoLockMinutes);
    els.vaultAutolock.value = String(res.state.autoLockMinutes);
  }
}

function bindEvents() {
  els.btnGoogleSignin.addEventListener('click', () => {
    void handleGoogleSignIn();
  });

  els.signinForm.addEventListener('submit', event => {
    void handleSignInSubmit(event);
  });

  els.unlockForm.addEventListener('submit', event => {
    void handleUnlockSubmit(event);
  });

  els.btnBiometricUnlock.addEventListener('click', () => {
    void handleBiometricUnlock();
  });

  els.btnBiometricEnable.addEventListener('click', () => {
    setBanner(els.vaultBanner, '', 'error');
    els.biometricEnrollForm.hidden = false;
    els.biometricEnrollMaster.value = '';
    els.biometricEnrollMaster.focus();
  });

  els.btnBiometricCancel.addEventListener('click', () => {
    els.biometricEnrollMaster.value = '';
    els.biometricEnrollForm.hidden = true;
    setBanner(els.vaultBanner, '', 'error');
  });

  els.biometricEnrollForm.addEventListener('submit', event => {
    void handleBiometricEnrollSubmit(event);
  });

  els.btnBiometricDisable.addEventListener('click', () => {
    void handleBiometricDisable();
  });

  els.toggleSigninPassword.addEventListener('click', () => {
    const show = els.signinPassword.type === 'password';
    setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, show);
  });

  els.toggleMasterPassword.addEventListener('click', () => {
    const show = els.unlockMaster.type === 'password';
    setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, show);
  });

  els.btnHeaderSync.addEventListener('click', () => {
    void handleSync();
  });

  els.btnUnlockSync.addEventListener('click', () => {
    void handleSync();
  });

  els.btnHeaderLock.addEventListener('click', () => {
    void handleQuickLock();
  });

  els.btnUnlockSignout.addEventListener('click', () => {
    void handleSignOut();
  });

  els.btnVaultSignout.addEventListener('click', () => {
    void handleSignOut();
  });

  els.unlockAutolock.addEventListener('change', event => {
    void handleAutoLockChange(event);
  });

  els.vaultAutolock.addEventListener('change', event => {
    void handleAutoLockChange(event);
  });

  els.vaultSearch.addEventListener('input', () => {
    renderVaultList();
    void pingActivityThrottled();
  });

  els.vaultList.addEventListener('pointerdown', () => {
    void pingActivityThrottled();
  });

  els.btnLang.addEventListener('click', () => {
    const nextLang = state.lang === 'ar' ? 'en' : 'ar';
    applyLanguage(nextLang);
    renderState(state.appState);
    void savePopupPrefs({ language: state.lang, theme: state.theme });
  });

  els.btnTheme.addEventListener('click', () => {
    const idx = THEME_CYCLE.indexOf(state.theme);
    const nextTheme = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    applyTheme(nextTheme);
    void savePopupPrefs({ language: state.lang, theme: state.theme });
  });

  const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (state.theme === 'system') {
      applyTheme('system');
    }
  });

  window.addEventListener('unload', clearSensitiveUiState);
  window.addEventListener('pagehide', clearSensitiveUiState);
}

async function init() {
  collectElements();
  bindEvents();

  const [savedPrefs, stateRes, bioSupported] = await Promise.all([
    loadPopupPrefs(),
    sendBackgroundMessage('hirz:getState'),
    detectBiometricPrfSupport(),
  ]);

  state.biometricSupported = bioSupported;
  const bgState = stateRes.ok ? stateRes.state : null;
  const fallbackLang = navigator.language?.toLowerCase().startsWith('ar') ? 'ar' : 'en';
  const initialLang = savedPrefs?.language ?? bgState?.language ?? fallbackLang;
  const initialTheme = savedPrefs?.theme ?? bgState?.theme ?? 'system';

  applyTheme(initialTheme);
  applyLanguage(initialLang);
  renderState(bgState);

  if (bgState?.signedIn && bgState?.unlocked) {
    await loadItems();
    els.vaultSearch.focus();
  } else if (bgState?.signedIn) {
    els.unlockMaster.focus();
  } else {
    els.signinEmail.focus();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void init();
});
