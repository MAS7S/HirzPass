import { findMatchingItems, parseMatchUrl } from '../core/domain-match.js';
import {
  detectBiometricPrfSupport,
  enrollWebAuthnPrf,
  mapWebAuthnErrorKey,
  unlockWithWebAuthnPrf,
} from './biometric.js';
import { formatAccountCount, formatSyncTime, normalizeLanguage, translate } from './i18n.js';
import { loadPopupPrefs, savePopupPrefs, sendBackgroundMessage } from './rpc.js';

const ACTIVITY_THROTTLE_MS = 15_000;
const CLIPBOARD_CLEAR_MS = 30_000;
const ALLOWED_AUTO_LOCK_SET = new Set([1, 5, 15, 30]);
const THEME_CYCLE = ['system', 'light', 'dark'];

const urlParams = new URLSearchParams(globalThis.location?.search || '');
const QUICK_FILL_MODE = urlParams.get('mode') === 'quickfill';
const rawQuickTabId = urlParams.get('tabId');
const QUICK_FILL_TAB_ID = rawQuickTabId !== null && /^\d+$/.test(rawQuickTabId) ? Number(rawQuickTabId) : null;

const state = {
  appState: null,
  items: [],
  quickFillActive: QUICK_FILL_MODE,
  activeTabId: null,
  activeTabUrl: '',
  activeTabDomain: '',
  activeTabPanel: 'vault', // 'vault' | 'editor' | 'generator'
  editingId: null,
  generatedPassword: '',
  totpEntries: new Map(), // id -> { code, period, remainingSeconds, els: Set<{ codeEl, timerEl }> }
  totpInterval: null,
  lang: 'en',
  theme: 'system',
  biometricSupported: false,
  webauthnSupported: false,
  nativeAvailable: false,
  autoBiometricAttempted: false,
  autoBiometricSuppressed: false,
  biometricUnlockInFlight: null,
  busy: false,
  lastActivityPingAt: 0,
  toastTimer: null,
  clipboardFallbackTimer: null,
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
  els.viewQuickFillStatus = $('view-quickfill-status');
  els.quickFillStatusTitle = $('quickfill-status-title');
  els.quickFillStatusDesc = $('quickfill-status-desc');
  els.btnQuickFillMaster = $('btn-quickfill-master');
  els.viewQuickPick = $('view-quickpick');
  els.quickPickTitle = $('quickpick-title');
  els.quickPickHost = $('quickpick-host');
  els.quickPickList = $('quickpick-list');
  els.btnQuickPickOpenVault = $('btn-quickpick-open-vault');
  els.tabVault = $('tab-vault');
  els.tabGenerator = $('tab-generator');
  els.panelVault = $('panel-vault');
  els.panelEditor = $('panel-editor');
  els.panelGenerator = $('panel-generator');

  els.vaultSearch = $('vault-search');
  els.btnAddAccount = $('btn-add-account');
  els.labelAddAccount = $('label-add-account');
  els.vaultResultsMeta = $('vault-results-meta');
  els.vaultBanner = $('vault-banner');
  els.matchingSection = $('matching-section');
  els.matchingTitle = $('matching-title');
  els.matchingHost = $('matching-host');
  els.matchingList = $('matching-list');
  els.allAccountsHeading = $('all-accounts-heading');
  els.labelAllAccounts = $('label-all-accounts');
  els.vaultList = $('vault-list');
  els.vaultEmpty = $('vault-empty');
  els.emptyTitle = $('empty-title');
  els.emptyDesc = $('empty-desc');

  els.editorHeading = $('editor-heading');
  els.btnEditorCancel = $('btn-editor-cancel');
  els.editorForm = $('editor-form');
  els.labelEditorTitle = $('label-editor-title');
  els.editorTitleInput = $('editor-title-input');
  els.labelEditorUsername = $('label-editor-username');
  els.editorUsernameInput = $('editor-username-input');
  els.labelEditorPassword = $('label-editor-password');
  els.btnEditorGenerate = $('btn-editor-generate');
  els.editorPasswordInput = $('editor-password-input');
  els.toggleEditorPassword = $('toggle-editor-password');
  els.labelEditorUrl = $('label-editor-url');
  els.editorUrlInput = $('editor-url-input');
  els.labelEditorWebsites = $('label-editor-websites');
  els.editorWebsitesInput = $('editor-websites-input');
  els.labelEditorTotp = $('label-editor-totp');
  els.editorTotpInput = $('editor-totp-input');
  els.toggleEditorTotp = $('toggle-editor-totp');
  els.labelEditorNotes = $('label-editor-notes');
  els.editorNotesInput = $('editor-notes-input');
  els.editorFavoriteInput = $('editor-favorite-input');
  els.labelEditorFavorite = $('label-editor-favorite');
  els.btnEditorSave = $('btn-editor-save');

  els.generatorOutput = $('generator-output');
  els.generatorStrength = $('generator-strength');
  els.btnGeneratorRegen = $('btn-generator-regen');
  els.labelGenLength = $('label-gen-length');
  els.genLengthVal = $('gen-length-val');
  els.genLength = $('gen-length');
  els.genUpper = $('gen-upper');
  els.genLower = $('gen-lower');
  els.genDigits = $('gen-digits');
  els.genSymbols = $('gen-symbols');
  els.labelGenUpper = $('label-gen-upper');
  els.labelGenLower = $('label-gen-lower');
  els.labelGenDigits = $('label-gen-digits');
  els.labelGenSymbols = $('label-gen-symbols');
  els.btnGeneratorCopy = $('btn-generator-copy');
  els.btnGeneratorInsert = $('btn-generator-insert');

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

function stopTotpTicker() {
  if (state.totpInterval) {
    clearInterval(state.totpInterval);
    state.totpInterval = null;
  }
  state.totpEntries.clear();
}

function clearEditorFields() {
  state.editingId = null;
  if (els.editorTitleInput) els.editorTitleInput.value = '';
  if (els.editorUsernameInput) els.editorUsernameInput.value = '';
  if (els.editorPasswordInput) {
    els.editorPasswordInput.value = '';
    setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, false);
  }
  if (els.editorUrlInput) els.editorUrlInput.value = '';
  if (els.editorWebsitesInput) els.editorWebsitesInput.value = '';
  if (els.editorTotpInput) {
    els.editorTotpInput.value = '';
    setPasswordVisibility(els.editorTotpInput, els.toggleEditorTotp, false);
  }
  if (els.editorNotesInput) els.editorNotesInput.value = '';
  if (els.editorFavoriteInput) els.editorFavoriteInput.checked = false;
}

function clearVaultMemory() {
  stopTotpTicker();
  state.items.length = 0;
  state.items = [];
  state.generatedPassword = '';
  if (els.generatorOutput) els.generatorOutput.textContent = '';
  if (els.matchingList) els.matchingList.replaceChildren();
  if (els.matchingSection) els.matchingSection.hidden = true;
  if (els.vaultList) els.vaultList.replaceChildren();
  if (els.vaultSearch) els.vaultSearch.value = '';
  clearEditorFields();
}

function clearSensitiveUiState() {
  clearVaultMemory();
  $('pending-master').value = '';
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
  }, 2200);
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
  $('settings-theme').value = state.theme;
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

  for (const el of document.querySelectorAll('[data-label]')) el.textContent = t(el.dataset.label);
  for (const [id, key] of [['btn-settings', 'settings.title'], ['btn-settings-back', 'settings.back']]) {
    $(id).title = t(key);
    $(id).setAttribute('aria-label', t(key));
  }
  $('settings-language').value = state.lang;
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

  els.tabVault.textContent = t('tabs.vault');
  els.tabGenerator.textContent = t('tabs.generator');
  els.vaultSearch.placeholder = t('vault.searchPlaceholder');
  els.vaultSearch.setAttribute('aria-label', t('vault.searchLabel'));
  els.labelAddAccount.textContent = t('vault.addAccount');
  els.matchingTitle.textContent = t('vault.matchingTitle');
  els.labelAllAccounts.textContent = t('vault.allAccountsTitle');
  els.quickPickTitle.textContent = t('quickpick.title');
  els.btnQuickPickOpenVault.textContent = t('quickpick.openFullVault');
  if (els.btnQuickFillMaster) els.btnQuickFillMaster.textContent = t('quickfill.useMaster');

  els.editorHeading.textContent = state.editingId ? t('editor.editTitle') : t('editor.addTitle');
  els.btnEditorCancel.textContent = t('editor.cancel');
  els.labelEditorTitle.textContent = t('editor.titleLabel');
  els.editorTitleInput.placeholder = t('editor.titlePlaceholder');
  els.labelEditorUsername.textContent = t('editor.usernameLabel');
  els.labelEditorPassword.textContent = t('editor.passwordLabel');
  els.btnEditorGenerate.textContent = t('editor.generateInline');
  els.labelEditorUrl.textContent = t('editor.urlLabel');
  els.editorUrlInput.placeholder = t('editor.urlPlaceholder');
  els.labelEditorWebsites.textContent = t('editor.websitesLabel');
  els.labelEditorTotp.textContent = t('editor.totpLabel');
  els.labelEditorNotes.textContent = t('editor.notesLabel');
  els.labelEditorFavorite.textContent = t('editor.favoriteLabel');
  els.btnEditorSave.textContent = t('editor.save');

  els.labelGenLength.textContent = t('generator.length');
  els.labelGenUpper.textContent = t('generator.uppercase');
  els.labelGenLower.textContent = t('generator.lowercase');
  els.labelGenDigits.textContent = t('generator.digits');
  els.labelGenSymbols.textContent = t('generator.symbols');
  els.btnGeneratorRegen.textContent = t('generator.regenerate');
  els.btnGeneratorCopy.textContent = t('generator.copy');
  els.btnGeneratorInsert.textContent = t('generator.insert');
  updateGeneratorStrengthDisplay();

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
  setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, els.editorPasswordInput.type === 'text');
  setPasswordVisibility(els.editorTotpInput, els.toggleEditorTotp, els.editorTotpInput.type === 'text');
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
    $('pending-sync'), $('pending-export'), $('pending-discard'), $('pending-confirm'), $('pending-cancel'), $('pending-master'),
    $('btn-settings'), $('btn-settings-back'), $('btn-settings-sync'), $('btn-native-check'),
    $('auto-copy-totp'), $('passkeys-enabled'), $('settings-language'), $('settings-theme'),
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
    els.btnAddAccount,
    els.btnEditorSave,
    els.btnEditorCancel,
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
  $('btn-settings-sync').textContent = busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow');
  els.btnUnlockSync.textContent = busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow');
  els.btnEditorSave.textContent = busy && mode === 'save' ? t('editor.saving') : t('editor.save');
}

function setActivePanel(panel) {
  state.activeTabPanel = panel;
  const settings = panel === 'settings';
  $('view-settings').hidden = !settings;
  document.querySelector('.tab-bar').hidden = settings;
  $('btn-settings').hidden = settings || panel === 'editor' || els.viewVault.hidden;
  els.headerCount.hidden = settings || els.viewVault.hidden;
  if (!settings) {
    els.biometricEnrollMaster.value = '';
    els.biometricEnrollForm.hidden = true;
  }
  els.panelVault.hidden = panel !== 'vault';
  els.panelEditor.hidden = panel !== 'editor';
  els.panelGenerator.hidden = panel !== 'generator';

  const onVaultTab = panel === 'vault' || panel === 'editor';
  els.tabVault.classList.toggle('is-active', onVaultTab);
  els.tabVault.setAttribute('aria-selected', String(onVaultTab));
  els.tabGenerator.classList.toggle('is-active', panel === 'generator');
  els.tabGenerator.setAttribute('aria-selected', String(panel === 'generator'));

  if (panel === 'generator' && !state.generatedPassword) {
    void refreshGeneratedPassword();
  }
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

async function copySecretWithAutoClear(secret, fieldLabel, button) {
  if (!secret) {
    showToast(t('clipboard.emptyText'), true);
    return false;
  }
  try {
    const session = await sendBackgroundMessage('hirz:touchActivity');
    if (!session.ok || !session.unlocked) {
      await handleBackgroundLocked();
      return false;
    }
    await navigator.clipboard.writeText(secret);
    markButtonCopied(button);
    clearTimeout(state.clipboardFallbackTimer);
    state.clipboardFallbackTimer = setTimeout(() => {
      void navigator.clipboard?.writeText?.('').catch(() => {});
    }, CLIPBOARD_CLEAR_MS);
    await sendBackgroundMessage('hirz:scheduleClipboardClear');
    showToast(fieldLabel ? `${t('clipboard.copiedClear')} · ${fieldLabel}` : t('clipboard.copiedClear'));
    return true;
  } catch {
    showToast(t('error.copy'), true);
    return false;
  }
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

    if (field === 'password') {
      await copySecretWithAutoClear(secret, t('field.password'), button);
      secret = '';
    } else {
      try {
        await navigator.clipboard.writeText(secret);
        secret = '';
        markButtonCopied(button);
        showToast(`${t('vault.copied')} · ${t('field.username')}`);
      } catch {
        secret = '';
        showToast(t('error.copy'), true);
      }
    }
  } finally {
    if (field === 'username') {
      button.disabled = !item.username;
    } else {
      button.disabled = false;
    }
  }
}

async function handleCopyTotp(item, button) {
  if (state.busy) return;
  button.disabled = true;
  try {
    const res = await sendBackgroundMessage('hirz:getTotpCode', { id: item.id });
    if (!res.ok) {
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'totp.invalid'), true);
      return;
    }
    updateTotpEntry(item.id, res);
    await copySecretWithAutoClear(res.code, t('field.totp'), button);
  } finally {
    button.disabled = false;
  }
}

async function handleFillTab(item, kind, button) {
  if (state.busy || state.activeTabId === null) return;
  button.disabled = true;
  try {
    const res = await sendBackgroundMessage('hirz:fillTab', {
      tabId: state.activeTabId,
      id: item.id,
      kind,
    });
    if (!res.ok) {
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'autofill.noFields'), true);
      return;
    }
    showToast(t('vault.filled'));
  } finally {
    button.disabled = false;
  }
}

function formatTotpDisplay(code) {
  const clean = String(code || '');
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  if (clean.length === 8) return `${clean.slice(0, 4)} ${clean.slice(4)}`;
  return clean || '••••••';
}

function renderTotpSlot(entry) {
  if (!entry) return;
  const formatted = formatTotpDisplay(entry.code);
  const remainingText = t('vault.totpRemaining', { count: entry.remainingSeconds });
  const expiring = entry.remainingSeconds <= 5;
  for (const target of entry.targets) {
    target.codeEl.textContent = formatted;
    target.timerEl.textContent = remainingText;
    target.timerEl.classList.toggle('is-expiring', expiring);
  }
}

function updateTotpEntry(id, res) {
  const existing = state.totpEntries.get(id);
  if (!existing) return;
  existing.code = res.code;
  existing.period = res.period || 30;
  existing.remainingSeconds = res.remainingSeconds || 30;
  renderTotpSlot(existing);
}

async function refreshTotpForId(id) {
  if (!state.appState?.unlocked) return;
  const res = await sendBackgroundMessage('hirz:getTotpCode', { id });
  if (!res.ok) {
    if (res.errorKey === 'error.locked') {
      await handleBackgroundLocked();
    }
    return;
  }
  updateTotpEntry(id, res);
}

function ensureTotpTickerRunning() {
  if (state.totpInterval || state.totpEntries.size === 0) return;
  state.totpInterval = setInterval(() => {
    if (!state.appState?.unlocked || state.totpEntries.size === 0) {
      stopTotpTicker();
      return;
    }
    for (const [id, entry] of state.totpEntries.entries()) {
      if (!entry.code) continue;
      entry.remainingSeconds -= 1;
      if (entry.remainingSeconds <= 0) {
        entry.remainingSeconds = entry.period || 30;
        void refreshTotpForId(id);
      }
      renderTotpSlot(entry);
    }
  }, 1000);
}

function registerTotpTarget(id, codeEl, timerEl) {
  let entry = state.totpEntries.get(id);
  if (!entry) {
    entry = { code: '', period: 30, remainingSeconds: 30, targets: new Set() };
    state.totpEntries.set(id, entry);
    void refreshTotpForId(id);
  }
  entry.targets.add({ codeEl, timerEl });
  if (entry.code) {
    renderTotpSlot(entry);
  }
  ensureTotpTickerRunning();
}

function buildAccountCard(item, { isMatching = false } = {}) {
  const fragment = els.rowTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.account-card');
  const initialEl = fragment.querySelector('.account-initial');
  const favEl = fragment.querySelector('.account-fav');
  const titleEl = fragment.querySelector('.account-title');
  const hostEl = fragment.querySelector('.account-host');
  const sepEl = fragment.querySelector('.account-sep');
  const userEl = fragment.querySelector('.account-user');
  const fillBtn = fragment.querySelector('.fill-btn');
  const copyUserBtn = fragment.querySelector('.copy-user-btn');
  const copyPassBtn = fragment.querySelector('.copy-pass-btn');
  const editBtn = fragment.querySelector('.edit-btn');
  const totpRow = fragment.querySelector('.account-totp-row');
  const totpCodeEl = fragment.querySelector('.totp-code');
  const totpTimerEl = fragment.querySelector('.totp-timer');
  const fillTotpBtn = fragment.querySelector('.fill-totp-btn');
  const copyTotpBtn = fragment.querySelector('.copy-totp-btn');

  const host = extractHost(item);
  initialEl.textContent = getInitial(item.title, host);
  if (item.favorite) {
    favEl.hidden = false;
    favEl.setAttribute('aria-label', t('vault.favorite'));
    card.classList.add('is-favorite');
  }
  if (isMatching) {
    card.classList.add('is-matching');
  }

  titleEl.textContent = item.hasSiteKey ? t('settings.passkeys') + ' · ' + item.title : item.title;
  copyPassBtn.hidden = Boolean(item.passkeyOnly);
  hostEl.textContent = host;
  hostEl.hidden = !host;

  userEl.textContent = item.username || '';
  userEl.hidden = !item.username;
  sepEl.hidden = !(host && item.username);

  if (isMatching && state.activeTabId !== null) {
    fillBtn.hidden = false;
    fillBtn.textContent = t('vault.fillAction');
    fillBtn.addEventListener('click', () => {
      void handleFillTab(item, 'login', fillBtn);
    });
  }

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

  const editLabel = t('vault.editAccount');
  editBtn.setAttribute('aria-label', `${editLabel}: ${item.title}`);
  editBtn.title = editLabel;
  editBtn.addEventListener('click', () => {
    void openEditorForItem(item.id);
  });

  if (item.hasTotp) {
    totpRow.hidden = false;
    copyTotpBtn.setAttribute('aria-label', `${t('vault.copyTotp')}: ${item.title}`);
    copyTotpBtn.title = t('vault.copyTotp');
    copyTotpBtn.addEventListener('click', () => {
      void handleCopyTotp(item, copyTotpBtn);
    });
    if (isMatching && state.activeTabId !== null) {
      fillTotpBtn.hidden = false;
      fillTotpBtn.textContent = t('vault.fillTotp');
      fillTotpBtn.addEventListener('click', () => {
        void handleFillTab(item, 'totp', fillTotpBtn);
      });
    }
    registerTotpTarget(item.id, totpCodeEl, totpTimerEl);
  }

  return fragment;
}

function renderVaultList() {
  stopTotpTicker();

  const needle = els.vaultSearch.value.trim().toLowerCase();
  const filtered = state.items.filter(item => matchesQuery(item, needle));
  const total = state.items.length;

  els.headerCount.textContent = String(total);
  els.headerCount.hidden = state.activeTabPanel === 'settings';

  if (needle) {
    els.vaultResultsMeta.textContent = t('vault.filteredCount', { shown: filtered.length, total });
  } else {
    els.vaultResultsMeta.textContent = formatAccountCount(state.lang, total);
  }

  const matchingPairs = !needle && state.activeTabUrl
    ? findMatchingItems(state.activeTabUrl, state.items.filter(item => !item.passkeyOnly))
    : [];
  const matchingIds = new Set(matchingPairs.map(pair => pair.item.id));

  els.matchingList.replaceChildren();
  if (matchingPairs.length > 0) {
    els.matchingSection.hidden = false;
    els.matchingHost.textContent = state.activeTabDomain || '';
    els.matchingHost.hidden = !state.activeTabDomain;
    const matchBatch = document.createDocumentFragment();
    for (const { item } of matchingPairs) {
      matchBatch.appendChild(buildAccountCard(item, { isMatching: true }));
    }
    els.matchingList.appendChild(matchBatch);
  } else {
    els.matchingSection.hidden = true;
  }

  const remaining = needle
    ? filtered
    : filtered.filter(item => !matchingIds.has(item.id));

  els.allAccountsHeading.hidden = !(matchingPairs.length > 0 && remaining.length > 0);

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
  for (const item of remaining) {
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
  const silentQuickFill = state.quickFillActive && signedIn;
  document.body?.classList?.toggle('is-quickfill', silentQuickFill);

  els.viewSignIn.hidden = signedIn;
  els.viewUnlock.hidden = !signedIn || unlocked || silentQuickFill;
  if (els.viewQuickFillStatus) {
    els.viewQuickFillStatus.hidden = !silentQuickFill;
  }
  if (els.viewQuickPick) els.viewQuickPick.hidden = true;
  els.viewVault.hidden = !signedIn || !unlocked || state.quickFillActive;

  els.btnHeaderSync.hidden = !signedIn || silentQuickFill || unlocked;
  $('btn-settings').hidden = els.viewVault.hidden;
  els.btnLang.hidden = els.btnTheme.hidden = unlocked;
  els.btnHeaderLock.hidden = !signedIn || !unlocked || silentQuickFill;
  els.headerCount.hidden = !signedIn || !unlocked || silentQuickFill;

  if (!unlocked) {
    $('view-settings').hidden = true;
    $('settings-email').textContent = '';
    $('settings-sync-status').textContent = '';
    els.biometricEnrollMaster.value = '';
  }
  if (signedIn && unlocked) {
    els.headerTitle.textContent = state.appState.vaultName || t('app.name');
    const minutes = String(state.appState.autoLockMinutes || 5);
    els.vaultAutolock.value = ALLOWED_AUTO_LOCK_SET.has(Number(minutes)) ? minutes : '5';

    const canBiometrics = state.biometricSupported;
    const bioEnabled = Boolean(state.appState.biometricEnabled);
    $('auto-copy-totp').checked = state.appState.autoCopyTotp !== false;
    $('passkeys-enabled').checked = state.appState.passkeysEnabled !== false;
    $('settings-email').textContent = state.appState.email || '';
    $('settings-sync-status').textContent = t('settings.lastSync', { time: formatSyncTime(state.lang, state.appState.lastSyncAt) });
    renderNativeStatus();
    els.biometricBar.hidden = !canBiometrics && !bioEnabled;
    els.btnBiometricEnable.hidden = !canBiometrics || bioEnabled;
    els.biometricActiveRow.hidden = !bioEnabled;
    if (!canBiometrics || bioEnabled) {
      els.biometricEnrollForm.hidden = true;
      els.biometricEnrollMaster.value = '';
    }

    if (!state.quickFillActive) {
      setActivePanel(state.activeTabPanel);
      renderVaultList();
    }
  } else if (signedIn) {
    clearVaultMemory();
    state.activeTabPanel = 'vault';
    els.headerTitle.textContent = t('app.name');
    const blocked = Boolean(state.appState.pending);
    els.unlockForm.hidden = els.unlockDesc.hidden = blocked;
    els.unlockTitle.textContent = t(blocked ? 'pending.title' : 'unlock.title');
    els.unlockEmail.textContent = state.appState.email || '';
    els.biometricBar.hidden = true;

    const minutes = String(state.appState.autoLockMinutes || 5);
    els.unlockAutolock.value = ALLOWED_AUTO_LOCK_SET.has(Number(minutes)) ? minutes : '5';

    if (blocked) {
      els.unlockSyncStatus.textContent = t('error.pendingRebuild');
    } else if (!state.appState.hasCachedVault) {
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
    } else if (!blocked && reason === 'header_rotated') {
      setBanner(els.unlockNotice, t('unlock.rotatedNotice'), 'info');
    } else {
      setBanner(els.unlockNotice, '', 'info');
    }
  } else {
    clearVaultMemory();
    state.activeTabPanel = 'vault';
    els.headerTitle.textContent = t('app.name');
    els.biometricUnlockWrap.hidden = true;
    els.biometricBar.hidden = true;
    setBanner(els.unlockNotice, '', 'info');
    setBanner(els.unlockError, '', 'error');
    setBanner(els.vaultBanner, '', 'error');
  }
}

async function detectActiveTab() {
  if (typeof chrome === 'undefined' || !chrome?.tabs) return;
  try {
    let tab = null;
    if (QUICK_FILL_TAB_ID !== null && typeof chrome.tabs.get === 'function') {
      tab = await chrome.tabs.get(QUICK_FILL_TAB_ID).catch(() => null);
    }
    if (!tab && typeof chrome.tabs.query === 'function') {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    }
    state.activeTabId = typeof tab?.id === 'number' ? tab.id : QUICK_FILL_TAB_ID;
    const rawUrl = typeof tab?.url === 'string' ? tab.url : '';
    const parsed = parseMatchUrl(rawUrl);
    state.activeTabUrl = parsed ? rawUrl : '';
    state.activeTabDomain = parsed ? parsed.hostname.replace(/^www\./, '') : '';
  } catch {
    state.activeTabId = QUICK_FILL_TAB_ID;
    state.activeTabUrl = '';
    state.activeTabDomain = '';
  }
}

async function handleBackgroundLocked() {
  state.autoBiometricSuppressed = true;
  clearSensitiveUiState();
  const res = await sendBackgroundMessage('hirz:getState');
  if (res.ok && res.state) {
    renderState(res.state);
  } else {
    renderState({ ...(state.appState ?? {}), unlocked: false, lockReason: 'timeout' });
  }
}

async function loadItems({ render = true } = {}) {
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
  if (res.hasSyncConflict) setBanner(els.vaultBanner, t('error.syncConflict'), 'error');
  if (render && !state.quickFillActive) {
    renderVaultList();
  }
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

function openAddEditor() {
  clearEditorFields();
  setBanner(els.vaultBanner, '', 'error');
  state.editingId = null;
  els.editorHeading.textContent = t('editor.addTitle');
  const parsed = parseMatchUrl(state.activeTabUrl);
  if (parsed) {
    els.editorTitleInput.value = state.activeTabDomain || parsed.hostname;
    els.editorUrlInput.value = parsed.origin;
  }
  setActivePanel('editor');
  els.editorTitleInput.focus();
}

async function openEditorForItem(id) {
  if (state.busy) return;
  setBanner(els.vaultBanner, '', 'error');
  const res = await sendBackgroundMessage('hirz:getItemForEdit', { id });
  if (!res.ok) {
    if (res.errorKey === 'error.locked') {
      await handleBackgroundLocked();
      return;
    }
    setBanner(els.vaultBanner, t(res.errorKey || 'error.passwordUnavailable'), 'error');
    return;
  }
  clearEditorFields();
  state.editingId = res.item.id;
  els.editorHeading.textContent = t('editor.editTitle');
  els.editorTitleInput.value = res.item.title || '';
  els.editorUsernameInput.value = res.item.username || '';
  els.editorPasswordInput.value = res.item.password || '';
  els.editorUrlInput.value = res.item.url || '';
  els.editorWebsitesInput.value = (res.item.websites || []).join('\n');
  els.editorTotpInput.value = res.item.totp || '';
  els.editorNotesInput.value = res.item.notes || '';
  els.editorFavoriteInput.checked = Boolean(res.item.favorite);
  setActivePanel('editor');
  els.editorTitleInput.focus();
}

async function handleEditorSubmit(event) {
  event.preventDefault();
  if (state.busy) return;
  setBanner(els.vaultBanner, '', 'error');

  const title = els.editorTitleInput.value.trim();
  if (!title) {
    setBanner(els.vaultBanner, t('error.inputLength'), 'error');
    els.editorTitleInput.focus();
    return;
  }

  const websites = els.editorWebsitesInput.value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  setBusy(true, 'save');
  try {
    const res = await sendBackgroundMessage('hirz:saveItem', {
      id: state.editingId || undefined,
      title,
      username: els.editorUsernameInput.value.trim(),
      password: els.editorPasswordInput.value,
      url: els.editorUrlInput.value.trim(),
      websites,
      totp: els.editorTotpInput.value.trim(),
      notes: els.editorNotesInput.value,
      favorite: els.editorFavoriteInput.checked,
    });
    if (!res.ok) {
      if (showPendingResponse(res)) return;
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      setBanner(els.vaultBanner, t(res.errorKey || 'error.generic'), 'error');
      return;
    }

    clearEditorFields();
    setActivePanel('vault');
    await loadItems();
    showToast(res.synced ? t('editor.savedSynced') : t('editor.savedOffline'));
  } finally {
    setBusy(false);
  }
}

function getGeneratorOptions() {
  return {
    length: Number(els.genLength.value) || 20,
    uppercase: els.genUpper.checked,
    lowercase: els.genLower.checked,
    digits: els.genDigits.checked,
    symbols: els.genSymbols.checked,
  };
}

function updateGeneratorStrengthDisplay() {
  if (!els.generatorStrength) return;
  const opts = getGeneratorOptions();
  let alphabet = 0;
  if (opts.uppercase) alphabet += 26;
  if (opts.lowercase) alphabet += 26;
  if (opts.digits) alphabet += 10;
  if (opts.symbols) alphabet += 21;
  const activeCount = [opts.uppercase, opts.lowercase, opts.digits, opts.symbols].filter(Boolean).length;
  const bits = alphabet > 0 ? Math.max(0, opts.length - activeCount + 1) * Math.log2(alphabet) : 0;
  const rating = bits >= 64 ? 'strong' : bits >= 40 ? 'fair' : 'weak';
  els.generatorStrength.dataset.strength = rating;
  els.generatorStrength.textContent = t(`generator.${rating}`);
}

async function refreshGeneratedPassword() {
  const opts = getGeneratorOptions();
  els.genLengthVal.textContent = String(opts.length);
  updateGeneratorStrengthDisplay();
  const res = await sendBackgroundMessage('hirz:generatePassword', opts);
  if (res.ok && typeof res.password === 'string') {
    state.generatedPassword = res.password;
    els.generatorOutput.textContent = res.password;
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
      if (showPendingResponse(res)) return;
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
      if (showPendingResponse(res)) return;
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

function setQuickFillStatus(mode) {
  if (!els.viewQuickFillStatus) return;
  if (mode === 'filling') {
    els.quickFillStatusTitle.textContent = t('quickfill.filling');
    els.quickFillStatusDesc.textContent = t('quickfill.fillingDesc');
    els.btnQuickFillMaster.hidden = true;
  } else {
    els.quickFillStatusTitle.textContent = t('quickfill.verifying');
    els.quickFillStatusDesc.textContent = t('quickfill.verifyingDesc');
    els.btnQuickFillMaster.hidden = false;
  }
}

function exitQuickFillToUnlock() {
  state.quickFillActive = false;
  document.body?.classList?.remove('is-quickfill');
  if (els.viewQuickFillStatus) els.viewQuickFillStatus.hidden = true;
  renderState(state.appState);
  els.unlockMaster.focus();
}

function showQuickPickMatches(matches) {
  if (!els.viewQuickPick || !els.quickPickList) return;
  if (els.viewQuickFillStatus) els.viewQuickFillStatus.hidden = true;
  els.viewVault.hidden = true;
  els.viewQuickPick.hidden = false;
  els.quickPickHost.textContent = state.activeTabDomain || '';
  els.quickPickHost.hidden = !state.activeTabDomain;
  els.quickPickList.replaceChildren();

  for (const { item } of matches) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'account-card is-matching';
    btn.style.width = '100%';
    btn.style.textAlign = 'start';

    const main = document.createElement('div');
    main.className = 'account-card-main';
    main.style.width = '100%';

    const avatar = document.createElement('div');
    avatar.className = 'account-avatar';
    const initial = document.createElement('span');
    initial.className = 'account-initial';
    initial.textContent = getInitial(item.title, extractHost(item));
    avatar.appendChild(initial);

    const meta = document.createElement('div');
    meta.className = 'account-meta';
    const title = document.createElement('span');
    title.className = 'account-title';
    title.textContent = item.title || '';
    const user = document.createElement('span');
    user.className = 'account-user';
    user.textContent = item.username || '';
    meta.append(title, user);

    main.append(avatar, meta);
    if (item.hasTotp) {
      const badge = document.createElement('span');
      badge.className = 'totp-badge';
      badge.textContent = '2FA';
      main.appendChild(badge);
    }

    btn.appendChild(main);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const fillRes = await sendBackgroundMessage('hirz:fillTab', {
        tabId: state.activeTabId,
        id: item.id,
        kind: 'login',
      });
      if (fillRes.ok) {
        globalThis.close?.();
      } else {
        btn.disabled = false;
        showToast(t(fillRes.errorKey || 'autofill.noFields'), true);
      }
    });
    li.appendChild(btn);
    els.quickPickList.appendChild(li);
  }
}

async function maybeFulfillPendingAutofill() {
  const revealFullVault = () => {
    state.quickFillActive = false;
    document.body?.classList?.remove('is-quickfill');
    if (els.viewQuickFillStatus) els.viewQuickFillStatus.hidden = true;
    if (els.viewQuickPick) els.viewQuickPick.hidden = true;
    if (state.appState?.signedIn && state.appState?.unlocked) {
      renderState(state.appState);
    }
  };

  if (state.activeTabId === null || !state.activeTabUrl) {
    if (state.quickFillActive) revealFullVault();
    return;
  }
  const pendingRes = await sendBackgroundMessage('hirz:consumePendingFill', { tabId: state.activeTabId });
  if (!state.quickFillActive && (!pendingRes.ok || !pendingRes.hasPending)) return;

  const matches = findMatchingItems(state.activeTabUrl, state.items.filter(item => !item.passkeyOnly));
  if (matches.length === 0) {
    if (state.quickFillActive) revealFullVault();
    return;
  }

  if (state.quickFillActive && matches.length > 1) {
    showQuickPickMatches(matches);
    return;
  }

  const fillRes = await sendBackgroundMessage('hirz:fillTab', {
    tabId: state.activeTabId,
    id: matches[0].item.id,
    kind: 'login',
  });
  if (fillRes.ok) {
    if (state.quickFillActive) {
      globalThis.close?.();
      return;
    }
    showToast(t('vault.filled'));
  } else if (state.quickFillActive) {
    revealFullVault();
    showToast(t(fillRes.errorKey || 'autofill.noFields'), true);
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
      if (showPendingResponse(res)) return;
      setBanner(els.unlockError, t(res.errorKey || 'error.wrongMaster'), 'error');
      els.unlockMaster.focus();
      return;
    }
    state.lastActivityPingAt = Date.now();
    if (state.quickFillActive) setQuickFillStatus('filling');
    renderState(res.state);
    await loadItems({ render: !state.quickFillActive });
    await maybeFulfillPendingAutofill();
    if (!els.viewVault.hidden) els.vaultSearch.focus();
  } finally {
    setBusy(false);
  }
}

function shouldAutoPromptNativeBiometric(bgState) {
  return Boolean(
    bgState?.signedIn &&
    !bgState.unlocked &&
    bgState.hasCachedVault &&
    bgState.biometricEnabled &&
    bgState.biometricProvider === 'native' &&
    bgState.nativeBiometricReady &&
    !state.autoBiometricAttempted &&
    !state.autoBiometricSuppressed
  );
}

async function handleBiometricUnlock() {
  if (state.biometricUnlockInFlight) {
    return state.biometricUnlockInFlight;
  }
  if (state.busy || !state.biometricSupported) return;
  setBanner(els.unlockError, '', 'error');
  setBusy(true, 'biometric');

  const task = (async () => {
    let prfSecret = '';
    let shouldFocusMaster = false;
    try {
      const isNative = state.appState?.biometricProvider === 'native';
      const paramsRes = isNative
        ? { ok: true, provider: 'native' }
        : await sendBackgroundMessage('hirz:getBiometricParams');
      if (!paramsRes.ok) {
        shouldFocusMaster = true;
        setBanner(els.unlockError, t(paramsRes.errorKey || 'passkey.failed'), 'error');
        return;
      }
      if (paramsRes.provider === 'native') {
        const nativeUnlockRes = await sendBackgroundMessage('hirz:unlockBiometricInline');
        if (!nativeUnlockRes.ok) {
          if (state.quickFillActive) {
            exitQuickFillToUnlock();
          }
          shouldFocusMaster = true;
          const errKey = nativeUnlockRes.nativeUnavailable
            ? 'passkey.failed'
            : (nativeUnlockRes.errorKey || 'passkey.failed');
          setBanner(els.unlockError, t(errKey), 'error');
          return;
        }
        const stateRes = await sendBackgroundMessage('hirz:getState');
        state.lastActivityPingAt = Date.now();
        if (state.quickFillActive) setQuickFillStatus('filling');
        renderState(stateRes.ok ? stateRes.state : { ...state.appState, unlocked: true });
        await loadItems({ render: !state.quickFillActive });
        await maybeFulfillPendingAutofill();
        if (!els.viewVault.hidden) els.vaultSearch.focus();
        return;
      }

      prfSecret = await unlockWithWebAuthnPrf({
        credentialId: paramsRes.credentialId,
        salt: paramsRes.salt,
      });
      const unlockRes = await sendBackgroundMessage('hirz:unlockWithBiometric', { prfSecret });
      prfSecret = '';
      if (!unlockRes.ok) {
        shouldFocusMaster = true;
        setBanner(els.unlockError, t(unlockRes.errorKey || 'passkey.failed'), 'error');
        return;
      }
      state.lastActivityPingAt = Date.now();
      if (state.quickFillActive) setQuickFillStatus('filling');
      renderState(unlockRes.state);
      await loadItems({ render: !state.quickFillActive });
      await maybeFulfillPendingAutofill();
      if (!els.viewVault.hidden) els.vaultSearch.focus();
    } catch (error) {
      prfSecret = '';
      const key = mapWebAuthnErrorKey(error);
      if (key === 'passkey.unsupported') {
        state.biometricSupported = false;
      }
      if (state.quickFillActive) {
        exitQuickFillToUnlock();
      } else if (key === 'passkey.unsupported') {
        renderState(state.appState);
      }
      shouldFocusMaster = true;
      setBanner(els.unlockError, t(key), 'error');
    } finally {
      prfSecret = '';
      state.biometricUnlockInFlight = null;
      setBusy(false);
      if (shouldFocusMaster && !els.viewUnlock?.hidden) {
        els.unlockMaster?.focus();
      }
    }
  })();

  state.biometricUnlockInFlight = task;
  return task;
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

    const nativeProbe = await sendBackgroundMessage('hirz:probeNativeBiometric');
    if (nativeProbe.ok && nativeProbe.available) {
      const nativeEnrollRes = await sendBackgroundMessage('hirz:enrollNativeBiometric', { masterPassword });
      if (!nativeEnrollRes.ok) {
        setBanner(els.vaultBanner, t(nativeEnrollRes.errorKey || 'passkey.failed'), 'error');
        return;
      }
      els.biometricEnrollForm.hidden = true;
      renderState(nativeEnrollRes.state);
      showToast(t('unlock.biometricEnabledToast'));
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
      if (showPendingResponse(res)) return;
      if (['access.pending', 'access.required', 'error.pendingOwner'].includes(res.errorKey)) {
        await refreshAfterFailure(res.errorKey);
        return;
      }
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
  state.autoBiometricSuppressed = true;
  clearSensitiveUiState();
  setBanner(els.vaultBanner, '', 'error');
  setBanner(els.unlockError, '', 'error');
  setBusy(true, 'lock');
  let shouldFocusMaster = false;
  try {
    const res = await sendBackgroundMessage('hirz:lockVault');
    if (res.ok && res.state) {
      renderState(res.state);
      shouldFocusMaster = true;
    } else {
      await handleBackgroundLocked();
      shouldFocusMaster = true;
    }
  } finally {
    setBusy(false);
    if (shouldFocusMaster && !els.viewUnlock?.hidden) {
      els.unlockMaster?.focus();
    }
  }
}

let pendingReview = null;
let confirmation = null;

function closePending() {
  pendingReview = confirmation = null;
  $('pending-master').value = '';
  if ($('pending-dialog').open) $('pending-dialog').close();
}

function showPending(pending, confirmChoice = null) {
  pendingReview = pending;
  confirmation = confirmChoice;
  const { mode, count, locked } = pending;
  const rebuild = mode === 'rebuild';
  const recover = !confirmation && mode !== 'signOut';
  $('pending-title').textContent = t('pending.title');
  $('pending-message').textContent = t('pending.' + (confirmation ? confirmation + 'Warning' : mode), { count });
  setBanner($('pending-error'), '');
  $('pending-master').value = '';
  $('pending-label').textContent = t('pending.password');
  $('pending-password').hidden = !recover || !locked;
  $('pending-sync').hidden = rebuild || Boolean(confirmation);
  $('pending-sync').textContent = t('pending.sync');
  $('pending-export').hidden = $('pending-discard').hidden = !recover;
  $('pending-export').textContent = t('pending.export');
  $('pending-discard').textContent = t('pending.discard');
  $('pending-confirm').hidden = !confirmation;
  $('pending-confirm').classList.toggle('is-destructive', confirmation === 'discard');
  if (confirmation) $('pending-confirm').textContent = t('pending.' + confirmation + (rebuild ? 'Rebuild' : 'SignOut'));
  $('pending-cancel').textContent = t('editor.cancel');
  if (!$('pending-dialog').open) $('pending-dialog').showModal();
  $('pending-cancel').focus();
}

function showPendingResponse(res) {
  if (!res.pending) return false;
  if (res.state && !res.state.unlocked) {
    clearSensitiveUiState();
    state.quickFillActive = false;
    renderState(res.state);
  }
  showPending(res.pending);
  return true;
}

async function refreshAfterFailure(key) {
  closePending();
  const current = await sendBackgroundMessage('hirz:getState');
  if (current.ok) {
    if (!current.state.unlocked) clearSensitiveUiState();
    renderState(current.state);
  }
  const banner = !state.appState?.signedIn ? els.signinBanner
    : state.appState.unlocked ? els.vaultBanner : els.unlockError;
  setBanner(banner, t(key || 'error.generic'), 'error');
}

function downloadPending(backup) {
  const url = URL.createObjectURL(new Blob([backup], { type: 'application/json' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'hirz-pending-' + new Date().toISOString().slice(0, 10) + '.json';
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function handlePendingAction(choice) {
  if (state.busy) return;
  const request = pendingReview;
  const masterPassword = choice === 'export' ? $('pending-master').value : undefined;
  $('pending-master').value = '';
  setBusy(true, choice === 'sync' ? 'sync' : 'signout');
  try {
    const res = choice
      ? await sendBackgroundMessage('hirz:resolvePending', {
          choice, token: request.token, confirmed: choice === confirmation, masterPassword,
        })
      : await sendBackgroundMessage('hirz:signOut');
    if (showPendingResponse(res)) return;
    if (!res.ok) {
      if (request && !['access.pending', 'access.required', 'error.pendingChanged', 'error.pendingOwner'].includes(res.errorKey)) {
        if (res.errorKey === 'error.wrongMaster') showPending({ ...request, locked: true });
        setBanner($('pending-error'), t(res.errorKey || 'error.generic'), 'error');
      } else {
        await refreshAfterFailure(res.errorKey);
      }
      return;
    }
    if (choice === 'export') {
      try {
        downloadPending(res.backup);
        showPending(request, 'saved');
      } catch {
        setBanner($('pending-error'), t('error.generic'), 'error');
      }
      return;
    }
    closePending();
    clearSensitiveUiState();
    setBanner(els.signinBanner, '');
    setBanner(els.unlockError, '');
    setBanner(els.vaultBanner, '');
    renderState(res.state);
  } finally {
    setBusy(false);
    if ($('pending-dialog').open) $('pending-cancel').focus();
    else if (!state.appState?.signedIn) els.signinEmail.focus();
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

function renderNativeStatus() {
  $('native-status').textContent = t(state.nativeAvailable ? 'settings.connected' : 'settings.unavailable');
  $('native-status').classList.toggle('available', state.nativeAvailable);
}

async function checkNative() {
  $('native-status').textContent = t('settings.checking');
  const result = await sendBackgroundMessage('hirz:probeNativeBiometric');
  state.nativeAvailable = Boolean(result.ok && result.available);
  state.biometricSupported = state.webauthnSupported || state.nativeAvailable;
  if (state.activeTabPanel === 'settings') renderState(state.appState);
}

async function saveSettings(language, theme, passkeysEnabled = state.appState?.passkeysEnabled !== false, autoCopyTotp) {
  const result = await sendBackgroundMessage('hirz:setPreferences', { language, theme, passkeysEnabled, autoCopyTotp });
  if (result.ok) {
    applyTheme(theme);
    applyLanguage(language);
    renderState(result.state);
    await savePopupPrefs({ language, theme });
  } else {
    applyLanguage(state.lang);
    renderState(state.appState);
    showToast(t('error.generic'), true);
  }
}

function bindEvents() {
  $('pending-dialog').addEventListener('cancel', event => {
    event.preventDefault();
    if (!state.busy) closePending();
  });
  $('pending-cancel').addEventListener('click', closePending);
  $('pending-sync').addEventListener('click', () => void handlePendingAction('sync'));
  $('pending-export').addEventListener('click', () => void handlePendingAction('export'));
  $('pending-discard').addEventListener('click', () => showPending(pendingReview, 'discard'));
  $('pending-confirm').addEventListener('click', () => void handlePendingAction(confirmation));
  $('btn-settings').addEventListener('click', () => {
    setBanner(els.vaultBanner, '');
    setActivePanel('settings');
    $('view-settings').scrollTop = 0;
    $('btn-settings-back').focus();
    void checkNative();
  });
  $('btn-settings-back').addEventListener('click', () => {
    setBanner(els.vaultBanner, '');
    setActivePanel('vault');
    $('btn-settings').focus();
  });
  $('btn-settings-sync').addEventListener('click', handleSync);
  $('btn-native-check').addEventListener('click', checkNative);
  for (const id of ['settings-language', 'settings-theme', 'passkeys-enabled', 'auto-copy-totp']) {
    $(id).addEventListener('change', () => {
      void saveSettings($('settings-language').value, $('settings-theme').value, $('passkeys-enabled').checked, $('auto-copy-totp').checked);
    });
  }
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

  els.toggleEditorPassword.addEventListener('click', () => {
    const show = els.editorPasswordInput.type === 'password';
    setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, show);
  });

  els.toggleEditorTotp.addEventListener('click', () => {
    const show = els.editorTotpInput.type === 'password';
    setPasswordVisibility(els.editorTotpInput, els.toggleEditorTotp, show);
  });

  els.tabVault.addEventListener('click', () => {
    clearEditorFields();
    setActivePanel('vault');
  });

  els.tabGenerator.addEventListener('click', () => {
    setActivePanel('generator');
  });

  els.btnAddAccount.addEventListener('click', () => {
    openAddEditor();
  });

  els.btnEditorCancel.addEventListener('click', () => {
    clearEditorFields();
    setActivePanel('vault');
  });

  els.editorForm.addEventListener('submit', event => {
    void handleEditorSubmit(event);
  });

  els.btnEditorGenerate.addEventListener('click', async () => {
    const res = await sendBackgroundMessage('hirz:generatePassword', {
      length: 20,
      uppercase: true,
      lowercase: true,
      digits: true,
      symbols: true,
    });
    if (res.ok && typeof res.password === 'string') {
      els.editorPasswordInput.value = res.password;
      setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, true);
    }
  });

  els.genLength.addEventListener('input', () => {
    void refreshGeneratedPassword();
  });

  for (const checkbox of [els.genUpper, els.genLower, els.genDigits, els.genSymbols]) {
    checkbox.addEventListener('change', () => {
      const activeCount = [els.genUpper, els.genLower, els.genDigits, els.genSymbols].filter(c => c.checked).length;
      if (activeCount === 0) {
        checkbox.checked = true;
        return;
      }
      void refreshGeneratedPassword();
    });
  }

  els.btnGeneratorRegen.addEventListener('click', () => {
    void refreshGeneratedPassword();
  });

  els.btnGeneratorCopy.addEventListener('click', () => {
    void copySecretWithAutoClear(state.generatedPassword, t('field.password'), els.btnGeneratorCopy);
  });

  els.btnGeneratorInsert.addEventListener('click', async () => {
    if (!state.generatedPassword || state.activeTabId === null) {
      showToast(t('autofill.noFields'), true);
      return;
    }
    const res = await sendBackgroundMessage('hirz:fillTab', {
      tabId: state.activeTabId,
      kind: 'generated',
      value: state.generatedPassword,
    });
    if (!res.ok) {
      showToast(t(res.errorKey || 'autofill.noFields'), true);
      return;
    }
    showToast(t('generator.inserted'));
  });

  els.btnQuickFillMaster?.addEventListener('click', () => {
    exitQuickFillToUnlock();
  });

  els.btnQuickPickOpenVault?.addEventListener('click', () => {
    state.quickFillActive = false;
    document.body?.classList?.remove('is-quickfill');
    if (els.viewQuickFillStatus) els.viewQuickFillStatus.hidden = true;
    if (els.viewQuickPick) els.viewQuickPick.hidden = true;
    renderState(state.appState);
    els.vaultSearch.focus();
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
    void handlePendingAction();
  });

  els.btnVaultSignout.addEventListener('click', () => {
    void handlePendingAction();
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

  els.matchingList.addEventListener('pointerdown', () => {
    void pingActivityThrottled();
  });

  els.btnLang.addEventListener('click', () => {
    const nextLang = state.lang === 'ar' ? 'en' : 'ar';
    void saveSettings(nextLang, state.theme);
  });

  els.btnTheme.addEventListener('click', () => {
    const idx = THEME_CYCLE.indexOf(state.theme);
    const nextTheme = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    void saveSettings(state.lang, nextTheme);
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
  state.autoBiometricAttempted = false;
  state.autoBiometricSuppressed = false;
  state.biometricUnlockInFlight = null;
  collectElements();
  bindEvents();

  const [savedPrefs, stateRes, webauthnSupported] = await Promise.all([
    loadPopupPrefs(),
    sendBackgroundMessage('hirz:getState'),
    detectBiometricPrfSupport(),
    detectActiveTab(),
  ]);

  const bgState = stateRes.ok ? stateRes.state : null;
  let nativeAvailable = false;
  if (bgState?.biometricProvider === 'native' && !bgState?.unlocked) {
    nativeAvailable = Boolean(bgState.nativeBiometricReady);
  } else if (bgState?.signedIn) {
    const nativeProbe = await sendBackgroundMessage('hirz:probeNativeBiometric');
    nativeAvailable = Boolean(nativeProbe?.ok && nativeProbe.available);
  }

  state.webauthnSupported = webauthnSupported;
  state.nativeAvailable = nativeAvailable;
  state.biometricSupported = Boolean(
    webauthnSupported || nativeAvailable || bgState?.biometricProvider === 'native',
  );
  const fallbackLang = navigator.language?.toLowerCase().startsWith('ar') ? 'ar' : 'en';
  const initialLang = savedPrefs?.language ?? bgState?.language ?? fallbackLang;
  const initialTheme = savedPrefs?.theme ?? bgState?.theme ?? 'system';

  applyTheme(initialTheme);
  applyLanguage(initialLang);
  renderState(bgState);
  if (bgState?.pending) {
    if (state.quickFillActive) exitQuickFillToUnlock();
    showPending(bgState.pending);
    return;
  }
  if (savedPrefs && bgState && (bgState.theme !== initialTheme || bgState.language !== initialLang)) {
    void saveSettings(initialLang, initialTheme);
  }

  if (bgState?.signedIn && bgState?.unlocked) {
    if (state.quickFillActive) setQuickFillStatus('filling');
    await loadItems({ render: !state.quickFillActive });
    if (state.quickFillActive) {
      await maybeFulfillPendingAutofill();
    }
    if (!els.viewVault.hidden) {
      els.vaultSearch.focus();
    }
  } else if (bgState?.signedIn) {
    if (shouldAutoPromptNativeBiometric(bgState)) {
      state.autoBiometricAttempted = true;
      if (state.quickFillActive) {
        setQuickFillStatus('verifying');
      }
      void handleBiometricUnlock();
    } else if (
      state.quickFillActive &&
      state.biometricSupported &&
      bgState.biometricEnabled &&
      bgState.hasCachedVault
    ) {
      state.autoBiometricAttempted = true;
      setQuickFillStatus('verifying');
      void handleBiometricUnlock();
    } else {
      if (state.quickFillActive) {
        exitQuickFillToUnlock();
      } else {
        els.unlockMaster.focus();
      }
    }
  } else {
    if (state.quickFillActive) {
      state.quickFillActive = false;
      document.body?.classList?.remove('is-quickfill');
      renderState(bgState);
    }
    els.signinEmail.focus();
  }
}

export { handleBiometricUnlock, handleQuickLock, init, shouldAutoPromptNativeBiometric, state as popupState };

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('DOMContentLoaded', () => {
    void init();
  });
}
