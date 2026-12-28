import { findMatchingItems, parseMatchUrl } from '../core/domain-match.js';
import {
  detectBiometricPrfSupport,
  enrollWebAuthnPrf,
  mapWebAuthnErrorKey,
  unlockWithFingerprint,
} from './biometric.js';
import { formatSyncTime, normalizeLanguage, translate } from './i18n.js';
import { generatePassphrase } from './passphrase.js';
import { clearLastUsed, loadLastUsed, loadPopupPrefs, onSessionChanged, saveLastUsed, savePopupPrefs, sendBackgroundMessage } from './rpc.js';
import { firebaseOptions, useEmulators } from '../core/config.js';

const ACTIVITY_THROTTLE_MS = 15_000;
const MASTER_EYES = [['toggle-enroll-master', 'biometric-enroll-master'], ['toggle-pending-master', 'pending-master']];
const SORT_MODES = new Set(['lastUsed', 'name', 'modified', 'favorites']);
// The pages of the bottom bar. Every other page lies over one of them and has a Back button.
const ROOT_PANELS = new Set(['vault', 'browse', 'tools', 'account']);
// The sections of Browse: what they hold, their badge and color, and the title when they are empty.
const SECTIONS = {
  password: { title: 'full.catPasswords', tone: 'teal', empty: 'vault.emptyTitle', items: () => state.items.filter(item => !item.passkeyOnly) },
  passkey: { title: 'full.catPasskeys', tone: 'teal', empty: 'vault.emptyPasskeys', items: () => state.items.filter(item => item.hasSiteKey) },
  note: { title: 'full.catNotes', tone: 'lime', empty: 'vault.emptyNotes', items: () => ofType('note') },
  card: { title: 'full.catCards', tone: 'lime', empty: 'vault.emptyCards', items: () => ofType('card') },
  contact: { title: 'full.catContacts', tone: 'lime', empty: 'vault.emptyContacts', items: () => ofType('contact') },
  document: { title: 'full.catDocuments', tone: 'lime', empty: 'vault.emptyDocuments', items: () => ofType('document') },
  shared: { title: 'browse.shared', tone: 'white', empty: 'shared.noneTitle', note: 'shared.noneDescription', items: () => state.shared },
  folders: { title: 'nav.folders', tone: 'white', empty: 'folder.noneTitle', items: () => state.folders },
  trash: { title: 'nav.trash', tone: 'white', empty: 'trash.emptyTitle', note: 'trash.emptyDesc', items: () => state.trash },
};
const ofType = type => state.otherItems.filter(item => item.type === type);
const APP_URL = !useEmulators && firebaseOptions?.projectId ? `https://${firebaseOptions.projectId}.web.app/` : '';
const IS_TAB_VIEW = new URLSearchParams(globalThis.location?.search || '').get('view') === 'tab';
const CLIPBOARD_CLEAR_MS = 30_000;
const ALLOWED_AUTO_LOCK_SET = new Set([1, 5, 15, 30]);
const THEME_CYCLE = ['system', 'light', 'dark'];
const MASK = '••••••••••••';

const urlParams = new URLSearchParams(globalThis.location?.search || '');
const QUICK_FILL_MODE = urlParams.get('mode') === 'quickfill';
const rawQuickTabId = urlParams.get('tabId');
const QUICK_FILL_TAB_ID = rawQuickTabId !== null && /^\d+$/.test(rawQuickTabId) ? Number(rawQuickTabId) : null;

const state = {
  appState: null,
  items: [], // Passwords and passkeys.
  otherItems: [], // Notes, cards, contacts and documents.
  shared: [],
  quickFillActive: QUICK_FILL_MODE,
  activeTabId: null,
  activeTabOrigin: '',
  activeTabDomain: '',
  activeTabPanel: 'vault', // One of ROOT_PANELS, or 'detail' | 'editor' | 'generator' | 'notifications' | 'folder' | 'settings'
  editingId: null,
  generatedPassword: '',
  generatorMode: 'characters',
  view: 'vault', // 'vault' (Home) | 'folder' | a section of Browse
  folderId: '',
  folders: [],
  trash: [],
  hasSyncConflict: false,
  sort: 'lastUsed',
  lastUsed: new Map(),
  detail: null, // { item, trashed }
  rowMenuItem: null,
  editorReturn: 'vault',
  openPopover: null,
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
  els.signinCodeForm = $('signin-code-form');
  els.signinCode = $('signin-code');
  els.btnSigninCode = $('btn-signin-code');
  els.btnSigninCancel = $('btn-signin-cancel');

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
  els.btnNotifications = $('btn-notifications');
  els.notificationsDot = $('notifications-dot');
  els.btnTools = $('btn-tools');
  els.btnAccount = $('btn-account');
  els.topbar = $('popup-topbar');
  els.sectionHeading = $('section-heading-row');
  els.btnSectionBack = $('btn-section-back');
  els.btnSectionAdd = $('btn-section-add');
  els.listMetaTitle = $('list-meta-title');
  els.emptyIcon = $('empty-icon');
  els.sheetBackdrop = $('sheet-backdrop');
  els.btnHome = $('btn-home');
  els.btnBrowse = $('btn-browse');
  els.panelBrowse = $('panel-browse');
  els.panelTools = $('panel-tools');
  els.panelVault = $('panel-vault');
  els.panelDetail = $('panel-detail');
  els.panelEditor = $('panel-editor');
  els.panelGenerator = $('panel-generator');
  els.panelNotifications = $('panel-notifications');
  els.panelAccount = $('panel-account');
  els.panelFolder = $('panel-folder');
  els.vaultSort = $('vault-sort');
  els.bottomBar = $('popup-bottombar');
  els.btnFullscreen = $('btn-fullscreen');
  els.menuAdd = $('menu-add');
  els.menuRow = $('menu-row');
  els.menuMove = $('menu-move');
  els.menuMoveList = $('menu-move-list');
  els.menuMoveEmpty = $('menu-move-empty');
  els.rowMenuOpen = $('row-menu-open');
  els.rowMenuCopyUser = $('row-menu-copy-user');
  els.rowMenuCopyPass = $('row-menu-copy-pass');
  els.rowMenuCopyTotp = $('row-menu-copy-totp');
  els.rowMenuCopyNote = $('row-menu-copy-note');
  els.rowMenuMove = $('row-menu-move');
  els.rowMenuRemoveFolder = $('row-menu-remove-folder');
  els.rowMenuEdit = $('row-menu-edit');
  els.rowMenuTrash = $('row-menu-trash');
  els.rowMenuRestore = $('row-menu-restore');

  els.detailHero = $('detail-hero');
  els.detailInitial = $('detail-initial');
  els.detailTitle = $('detail-title');
  els.detailHost = $('detail-host');
  els.detailFav = $('detail-fav');
  els.detailTrashed = $('detail-trashed');
  els.detailEmailWarning = $('detail-email-warning');
  els.detailActions = $('detail-actions');
  els.btnDetailBack = $('btn-detail-back');
  els.btnDetailEdit = $('btn-detail-edit');
  els.btnDetailFill = $('btn-detail-fill');
  els.btnDetailOpen = $('btn-detail-open');
  els.btnDetailApp = $('btn-detail-app');
  els.detailInApp = $('detail-in-app');
  els.detailCard = $('detail-card');
  els.detailRowUsername = $('detail-row-username');
  els.detailUsername = $('detail-username');
  els.btnDetailCopyUser = $('btn-detail-copy-user');
  els.detailRowPassword = $('detail-row-password');
  els.detailPassword = $('detail-password');
  els.btnDetailReveal = $('btn-detail-reveal');
  els.btnDetailCopyPass = $('btn-detail-copy-pass');
  els.detailRowTotp = $('detail-row-totp');
  els.detailTotpCode = $('detail-totp-code');
  els.detailTotpTimer = $('detail-totp-timer');
  els.detailTotpFill = $('detail-totp-fill');
  els.btnDetailFillTotp = $('btn-detail-fill-totp');
  els.btnDetailCopyTotp = $('btn-detail-copy-totp');
  els.detailRowPasskey = $('detail-row-passkey');
  els.detailHealthCard = $('detail-health-card');
  els.detailHealth = $('detail-health');
  els.detailWebsitesCard = $('detail-websites-card');
  els.detailWebsites = $('detail-websites');
  els.detailNotesCard = $('detail-notes-card');
  els.detailNotes = $('detail-notes');
  els.btnDetailRevealNotes = $('btn-detail-reveal-notes');
  els.btnDetailCopyNotes = $('btn-detail-copy-notes');
  els.detailFolderCard = $('detail-folder-card');
  els.detailFolder = $('detail-folder');

  els.genModeCharacters = $('gen-mode-characters');
  els.genModeWords = $('gen-mode-words');
  els.generatorCharacterOptions = $('generator-character-options');
  els.generatorWordOptions = $('generator-word-options');
  els.genWords = $('gen-words');
  els.genWordsVal = $('gen-words-val');
  els.genSeparator = $('gen-separator');
  els.genWordUpper = $('gen-word-upper');
  els.genWordDigits = $('gen-word-digits');

  els.notificationConflict = $('notification-conflict');
  els.notificationsSyncStatus = $('notifications-sync-status');
  els.notificationsEmpty = $('notifications-empty');
  els.accountAvatar = $('account-avatar');
  els.btnAccount = $('btn-account');
  els.btnAccountIcon = $('btn-account-icon');
  els.btnAccountAvatar = $('btn-account-avatar');
  els.settingsAvatarWrap = $('settings-avatar-wrap');
  els.settingsAvatarIcon = $('settings-avatar-icon');
  els.settingsAvatar = $('settings-avatar');
  els.settingsVersion = $('settings-version');
  els.accountEmail = $('account-email');
  els.accountSyncStatus = $('account-sync-status');
  els.folderForm = $('folder-form');
  els.folderNameInput = $('folder-name-input');

  els.vaultSearch = $('vault-search');
  els.btnAddAccount = $('btn-add-account');
  els.vaultResultsMeta = $('vault-results-meta');
  els.vaultBanner = $('vault-banner');
  els.matchingSection = $('matching-section');
  els.matchingTitle = $('matching-title');
  els.matchingHost = $('matching-host');
  els.matchingList = $('matching-list');
  els.vaultList = $('vault-list');
  els.vaultEmpty = $('vault-empty');
  els.emptyTitle = $('empty-title');
  els.emptyDesc = $('empty-desc');

  els.editorHeading = $('editor-heading');
  els.btnEditorCancel = $('btn-editor-cancel');
  els.btnEditorSaveTop = $('btn-editor-save-top');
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
  els.editorFolderInput = $('editor-folder-input');
  els.editorAvatar = $('editor-avatar');
  els.btnEditorTrash = $('btn-editor-trash');
  els.labelEditorFavorite = $('label-editor-favorite');
  els.btnEditorSave = $('btn-editor-save');

  els.generatorOutput = $('generator-output');
  els.generatorStrength = $('generator-strength');
  els.generatorStrengthRow = $('generator-strength-row');
  els.generatorStrengthFill = $('generator-strength-fill');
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
  if (els.editorAvatar) {
    els.editorAvatar.dataset.faviconKey = '';
    els.editorAvatar.querySelector?.('.favicon-img')?.remove();
  }
}

function clearDetailSecrets() {
  if (els.detailInitial?.parentElement) {
    els.detailInitial.parentElement.dataset.faviconKey = '';
    els.detailInitial.parentElement.querySelector?.('.favicon-img')?.remove();
    els.detailInitial.hidden = false;
  }
  if (els.detailHero) delete els.detailHero.dataset.siteTone;
  if (els.detailTotpFill) {
    els.detailTotpFill.style.width = '100%';
    els.detailTotpFill.classList.remove('is-expiring');
  }
  if (els.detailPassword) els.detailPassword.textContent = MASK;
  if (els.detailNotes) els.detailNotes.textContent = MASK;
  if (els.detailPassword) els.detailPassword.classList.remove('is-revealed');
  if (els.detailNotes) els.detailNotes.classList.remove('is-revealed');
  setRevealState(els.btnDetailReveal, false);
  setRevealState(els.btnDetailRevealNotes, false);
}

function clearVaultMemory() {
  stopTotpTicker();
  closePopovers();
  clearDetailSecrets();
  state.detail = null;
  state.rowMenuItem = null;
  state.items.length = 0;
  state.items = [];
  state.otherItems = [];
  state.shared = [];
  state.avatarPhoto = null;
  popupFaviconCache.clear();
  els.accountAvatar?.replaceChildren();
  els.btnAccount?.classList.remove('has-avatar');
  if (els.btnAccountAvatar) {
    els.btnAccountAvatar.removeAttribute('src');
    els.btnAccountAvatar.hidden = true;
  }
  if (els.btnAccountIcon) els.btnAccountIcon.removeAttribute('hidden');
  els.settingsAvatarWrap?.classList.remove('has-avatar');
  if (els.settingsAvatar) {
    els.settingsAvatar.removeAttribute('src');
    els.settingsAvatar.hidden = true;
  }
  if (els.settingsAvatarIcon) els.settingsAvatarIcon.removeAttribute('hidden');
  if (els.settingsVersion) els.settingsVersion.textContent = '';
  const settingsEmailEl = $('settings-email');
  if (settingsEmailEl) settingsEmailEl.textContent = '';
  const settingsSyncEl = $('settings-sync-status');
  if (settingsSyncEl) settingsSyncEl.textContent = '';
  els.quickPickList?.replaceChildren();
  state.folders = [];
  state.trash = [];
  state.hasSyncConflict = false;
  state.view = 'vault';
  state.folderId = '';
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
  clearMaster('pending-master', 'toggle-pending-master');
  if (els.signinPassword) {
    els.signinPassword.value = '';
    setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, false);
  }
  if (els.unlockMaster) {
    els.unlockMaster.value = '';
    setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, false);
  }
  if (els.biometricEnrollMaster) {
    clearMaster('biometric-enroll-master', 'toggle-enroll-master');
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
  openIcon?.toggleAttribute('hidden', visible); // An SVG has no `hidden` property.
  closedIcon?.toggleAttribute('hidden', !visible);
}

function clearMaster(input, toggle) {
  $(input).value = '';
  setPasswordVisibility($(input), $(toggle), false);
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
  for (const el of document.querySelectorAll('[data-title]')) {
    el.title = t(el.dataset.title);
    el.setAttribute('aria-label', t(el.dataset.title));
  }
  for (const button of [els.btnDetailReveal, els.btnDetailRevealNotes]) {
    setRevealState(button, button.getAttribute('aria-pressed') === 'true');
  }
  for (const [id, key] of [['btn-settings-back', 'settings.back']]) {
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
  $('label-signin-code').textContent = t('auth.code');
  els.btnSigninCode.textContent = t('auth.submit');
  els.btnSigninCancel.textContent = t('auth.cancel');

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
  els.matchingTitle.textContent = t('vault.matchingTitle');
  els.quickPickTitle.textContent = t('quickpick.title');
  els.btnQuickPickOpenVault.textContent = t('quickpick.openFullVault');
  if (els.btnQuickFillMaster) els.btnQuickFillMaster.textContent = t('quickfill.useMaster');

  els.editorHeading.textContent = state.editingId ? t('editor.editTitle') : t('editor.addTitle');
  els.btnEditorCancel.setAttribute('aria-label', t('editor.cancel'));
  els.btnEditorCancel.title = t('editor.cancel');
  if (els.btnEditorSaveTop) {
    els.btnEditorSaveTop.setAttribute('aria-label', t('editor.save'));
    els.btnEditorSaveTop.title = t('editor.save');
  }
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
  setButtonLabel(els.btnGeneratorRegen, t('generator.regenerate'));
  setButtonLabel(els.btnGeneratorCopy, t('generator.copy'));
  setButtonLabel(els.btnGeneratorInsert, t('generator.insert'));
  setButtonLabel(els.btnDetailFill, t('vault.fillAction'));
  els.btnDetailFillTotp.textContent = t('vault.fillTotp');
  updateGeneratorStrengthDisplay();

  els.btnBiometricEnable.textContent = t('unlock.biometricEnable');
  els.labelBiometricActive.textContent = t('unlock.biometricEnabled');
  els.btnBiometricDisable.textContent = t('unlock.biometricDisable');
  els.labelBiometricMaster.textContent = t('unlock.biometricConfirmLabel');
  els.btnBiometricConfirm.textContent = t('unlock.biometricConfirmBtn');
  els.btnBiometricCancel.textContent = t('unlock.biometricCancelBtn');
  els.labelVaultAutolock.textContent = t('settings.autolock');
  setButtonLabel(els.btnVaultSignout, t('unlock.signOut'));

  updateAutoLockOptionLabels(els.unlockAutolock);
  updateAutoLockOptionLabels(els.vaultAutolock);

  setPasswordVisibility(els.signinPassword, els.toggleSigninPassword, els.signinPassword.type === 'text');
  setPasswordVisibility(els.unlockMaster, els.toggleMasterPassword, els.unlockMaster.type === 'text');
  setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, els.editorPasswordInput.type === 'text');
  setPasswordVisibility(els.editorTotpInput, els.toggleEditorTotp, els.editorTotpInput.type === 'text');
  for (const [toggle, input] of MASTER_EYES) setPasswordVisibility($(input), $(toggle), $(input).type === 'text');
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
    $('btn-settings-change-master'), $('btn-settings-import'), $('btn-settings-export'),
    $('auto-copy-totp'), $('passkeys-enabled'), $('settings-language'), $('settings-theme'),
    els.btnHeaderSync,
    els.btnHeaderLock,
    els.btnGoogleSignin,
    els.signinEmail,
    els.signinPassword,
    els.toggleSigninPassword,
    els.btnSigninSubmit,
    els.signinCode,
    els.btnSigninCode,
    els.btnSigninCancel,
    els.unlockMaster,
    els.toggleMasterPassword,
    els.btnUnlockSubmit,
    els.btnUnlockSync,
    els.btnBiometricUnlock,
    els.unlockAutolock,
    els.btnUnlockSignout,
    els.vaultSearch,
    els.btnAddAccount,
    els.btnSectionAdd,
    els.btnEditorSave,
    els.btnEditorSaveTop,
    els.btnEditorCancel,
    els.btnBiometricEnable,
    els.btnBiometricDisable,
    els.biometricEnrollMaster,
    els.btnBiometricConfirm,
    els.btnBiometricCancel,
    els.vaultAutolock,
    els.btnVaultSignout,
    $('btn-account-lock'), $('btn-account-signout'), $('btn-notifications-sync'), $('btn-folder-save'),
    els.btnDetailEdit,
  ];
  for (const control of controls) {
    if (control) control.disabled = busy;
  }

  els.btnHeaderSync.classList.toggle('is-spinning', busy && mode === 'sync');
  $('btn-notifications-sync').textContent = busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow');
  els.labelGoogleSignin.textContent = busy && mode === 'google' ? t('auth.googleBusy') : t('auth.google');
  els.btnSigninSubmit.textContent = busy && mode === 'signin' ? t('auth.signingIn') : t('auth.submit');
  els.labelBiometricUnlock.textContent = busy && mode === 'biometric' ? t('unlock.biometricBusy') : t('unlock.biometricBtn');
  els.btnBiometricConfirm.textContent = busy && mode === 'biometric-enroll'
    ? t('unlock.biometricEnabling')
    : t('unlock.biometricConfirmBtn');
  els.btnUnlockSubmit.textContent = busy && mode === 'unlock' ? t('unlock.unlocking') : t('unlock.submit');
  setButtonLabel($('btn-settings-sync'), busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow'));
  els.btnUnlockSync.textContent = busy && mode === 'sync' ? t('unlock.syncing') : t('unlock.syncNow');
  els.btnEditorSave.textContent = busy && mode === 'save' ? t('editor.saving') : t('editor.save');
}

function setActivePanel(panel) {
  if (panel === 'detail' && !state.detail) panel = 'vault';
  state.activeTabPanel = panel;
  closePopovers();
  const settings = panel === 'settings';
  $('view-settings').hidden = !settings;
  if (!settings) {
    clearMaster('biometric-enroll-master', 'toggle-enroll-master');
    els.biometricEnrollForm.hidden = true;
  }
  if (panel !== 'detail') {
    clearDetailSecrets();
    if (state.detail?.item?.hasTotp) stopTotpTicker();
  }
  els.panelVault.hidden = panel !== 'vault';
  els.panelBrowse.hidden = panel !== 'browse';
  els.panelTools.hidden = panel !== 'tools';
  els.panelDetail.hidden = panel !== 'detail';
  els.panelEditor.hidden = panel !== 'editor';
  els.panelGenerator.hidden = panel !== 'generator';
  els.panelNotifications.hidden = panel !== 'notifications';
  els.panelAccount.hidden = panel !== 'account';
  els.panelFolder.hidden = panel !== 'folder';
  els.bottomBar.hidden = !ROOT_PANELS.has(panel);
  renderFrame();

  if (panel === 'generator' && !state.generatedPassword) {
    void refreshGeneratedPassword();
  }
  if (panel === 'notifications' || panel === 'account') renderSidePanels();
}

/** The top bar belongs to Home. Every other page has a title of its own. */
function renderFrame() {
  const panel = state.activeTabPanel;
  const home = panel === 'vault' && state.view === 'vault';
  els.topbar.hidden = !els.viewVault.hidden && !home;
  els.sectionHeading.hidden = home;
  els.btnSectionAdd.hidden = state.view === 'trash' || state.view === 'shared';
  const current = home ? els.btnHome : panel === 'vault' || panel === 'browse' ? els.btnBrowse : panel === 'tools' ? els.btnTools : els.btnAccount;
  for (const button of [els.btnHome, els.btnBrowse, els.btnTools, els.btnAccount]) {
    if (button === current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

/** Opens a page of the bottom bar. */
function openRoot(panel) {
  setBanner(els.vaultBanner, '');
  if (panel === 'vault') {
    selectView('vault');
    return;
  }
  state.view = 'vault';
  state.folderId = '';
  state.detail = null;
  setActivePanel(panel);
}

/** One step back, for the Back buttons and Escape. Returns false on a page of the bottom bar. */
function goBack() {
  const panel = state.activeTabPanel;
  if (panel === 'editor') {
    els.btnEditorCancel.click();
  } else if (panel === 'detail' || panel === 'notifications' || panel === 'folder') {
    state.detail = null;
    setActivePanel('vault');
  } else if (panel === 'generator') {
    setActivePanel('tools');
    $('tool-generator').focus();
  } else if (panel === 'settings') {
    setBanner(els.vaultBanner, '');
    setActivePanel('account');
    $('btn-settings').focus();
  } else if (panel === 'vault' && state.view === 'folder') {
    selectView('folders');
  } else if (panel === 'vault' && state.view !== 'vault') {
    openRoot('browse');
  } else {
    return false;
  }
  return true;
}

function renderSidePanels() {
  const appState = state.appState ?? {};
  const syncText = t('settings.lastSync', { time: formatSyncTime(state.lang, appState.lastSyncAt) });
  els.notificationsSyncStatus.textContent = syncText;
  els.notificationConflict.hidden = !state.hasSyncConflict;
  els.notificationsEmpty.hidden = state.hasSyncConflict;
  els.notificationsDot.hidden = !state.hasSyncConflict;
  els.accountEmail.textContent = appState.email || '';
  const hasValidAvatar = Boolean(state.avatarPhoto && /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(state.avatarPhoto));
  if (hasValidAvatar) {
    els.accountAvatar.replaceChildren();
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.src = state.avatarPhoto;
    img.alt = '';
    els.accountAvatar.append(img);
    els.btnAccount?.classList.add('has-avatar');
    if (els.btnAccountAvatar) {
      els.btnAccountAvatar.src = state.avatarPhoto;
      els.btnAccountAvatar.hidden = false;
    }
    if (els.btnAccountIcon) els.btnAccountIcon.setAttribute('hidden', '');
    els.settingsAvatarWrap?.classList.add('has-avatar');
    if (els.settingsAvatar) {
      els.settingsAvatar.src = state.avatarPhoto;
      els.settingsAvatar.hidden = false;
    }
    if (els.settingsAvatarIcon) els.settingsAvatarIcon.setAttribute('hidden', '');
  } else {
    els.accountAvatar.replaceChildren();
    els.accountAvatar.textContent = getInitial(appState.email || '', '');
    els.btnAccount?.classList.remove('has-avatar');
    if (els.btnAccountAvatar) {
      els.btnAccountAvatar.removeAttribute('src');
      els.btnAccountAvatar.hidden = true;
    }
    if (els.btnAccountIcon) els.btnAccountIcon.removeAttribute('hidden');
    els.settingsAvatarWrap?.classList.remove('has-avatar');
    if (els.settingsAvatar) {
      els.settingsAvatar.removeAttribute('src');
      els.settingsAvatar.hidden = true;
    }
    if (els.settingsAvatarIcon) els.settingsAvatarIcon.removeAttribute('hidden');
  }
  els.accountSyncStatus.textContent = state.hasSyncConflict ? syncText : t('bottom.upToDate');
}

/* ---------- Popovers ---------- */

function closePopovers() {
  for (const menu of [els.menuAdd, els.menuRow, els.menuMove]) {
    if (menu) menu.hidden = true;
  }
  els.sheetBackdrop.hidden = true;
  els.viewVault.inert = els.topbar.inert = false;
  state.openPopover?.anchor?.setAttribute?.('aria-expanded', 'false');
  state.openPopover = null;
}


/** Opens a sheet at the bottom edge. The page behind it waits. */
function openPopover(menu, anchor) {
  closePopovers();
  menu.hidden = false;
  els.sheetBackdrop.hidden = false;
  els.viewVault.inert = els.topbar.inert = true;
  anchor.setAttribute('aria-expanded', 'true');
  state.openPopover = { menu, anchor };
  menu.querySelector?.('.menu-item:not([hidden]):not(:disabled)')?.focus?.();
}

function appIcon(name, className = '') {
  const icon = document.createElement('span');
  icon.className = `icon icon-${name}${className && ` ${className}`}`;
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function buildMenuItem(label, { checked = false, onSelect }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'menu-item';
  button.setAttribute('role', 'menuitemradio');
  button.setAttribute('aria-checked', String(checked));
  button.appendChild(appIcon('empty-folder'));
  const text = document.createElement('span');
  text.className = 'menu-label';
  text.textContent = label;
  button.appendChild(text);
  button.appendChild(appIcon('check-line', 'menu-check'));
  button.addEventListener('click', onSelect);
  return button;
}

function folderTitle(folderId) {
  return state.folders.find(folder => folder.id === folderId)?.title || '';
}


function selectView(view, folderId = '') {
  state.view = view;
  state.folderId = view === 'folder' ? folderId : '';
  els.vaultSearch.value = '';
  state.detail = null;
  setActivePanel('vault');
  renderVaultList();
  (view === 'vault' ? els.vaultSearch : els.btnSectionBack).focus();
}

function renderMoveMenu(item) {
  els.menuMoveList.replaceChildren();
  els.menuMoveEmpty.hidden = state.folders.length > 0;
  if (!state.folders.length) return;
  const options = [{ id: '', title: t('move.none') }, ...state.folders];
  for (const folder of options) {
    els.menuMoveList.appendChild(buildMenuItem(folder.title, {
      checked: (item.folderId || '') === folder.id,
      onSelect: () => void handleMoveItem(item, folder),
    }));
  }
}

function openRowMenu(item, anchor) {
  state.rowMenuItem = item;
  const isPassword = !item.type || item.type === 'password';
  const isTrashed = Boolean(item.trashed);
  const host = extractHost(item);
  $('row-menu-title').textContent = item.title || '';
  $('row-menu-sub').textContent = item.username || host;
  setItemBadge($('row-menu-initial'), item);
  els.rowMenuOpen.hidden = isTrashed || !safeWebUrl(item.url || item.websites?.[0] || '');
  els.rowMenuCopyUser.hidden = !isPassword || isTrashed;
  els.rowMenuCopyUser.disabled = !item.username;
  els.rowMenuCopyPass.hidden = !isPassword || isTrashed || Boolean(item.passkeyOnly);
  els.rowMenuCopyTotp.hidden = !isPassword || isTrashed || !item.hasTotp;
  els.rowMenuCopyNote.hidden = isTrashed || !item.hasNotes;
  els.rowMenuMove.hidden = isTrashed;
  if (els.rowMenuRemoveFolder) els.rowMenuRemoveFolder.hidden = isTrashed || !item.folderId;
  els.rowMenuEdit.hidden = !isPassword || isTrashed;
  if (els.rowMenuTrash) els.rowMenuTrash.hidden = isTrashed;
  if (els.rowMenuRestore) els.rowMenuRestore.hidden = !isTrashed;
  openPopover(els.menuRow, anchor);
}

/* ---------- Last used ---------- */

function recordUse(id) {
  if (!id) return;
  state.lastUsed.set(id, Date.now());
  void saveLastUsed(state.lastUsed);
}

function safeWebUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

function openExternal(url) {
  if (!url) return;
  if (typeof chrome !== 'undefined' && typeof chrome?.tabs?.create === 'function') {
    void chrome.tabs.create({ url }).catch(() => {});
  } else {
    globalThis.open?.(url, '_blank', 'noopener');
  }
}

function isMatchingItem(item) {
  return Boolean(state.activeTabId !== null && state.activeTabOrigin &&
    findMatchingItems(state.activeTabOrigin, [item]).length);
}

function setRevealState(button, visible) {
  if (!button) return;
  button.setAttribute('aria-pressed', visible ? 'true' : 'false');
  const label = visible ? t('action.hide') : t('action.show');
  button.setAttribute('aria-label', label);
  button.title = label;
  const openIcon = button.querySelector('.eye-open');
  const closedIcon = button.querySelector('.eye-closed');
  if (openIcon) openIcon.hidden = visible;
  if (closedIcon) closedIcon.hidden = !visible;
}

/* ---------- Item detail ---------- */

function openDetail(item, { trashed = false } = {}) {
  if (!item) return;
  stopTotpTicker();
  state.detail = { item, trashed };
  setActivePanel('detail');
  clearDetailSecrets();

  const host = extractHost(item);
  const isPassword = !item.type || item.type === 'password';
  setItemBadge(els.detailInitial, item);
  if (els.detailHero) els.detailHero.dataset.siteTone = isPassword ? avatarTone(host) : 'none';
  els.detailTitle.textContent = item.title || '';
  els.detailHost.textContent = host;
  els.detailHost.hidden = !host;
  els.detailFav.hidden = !item.favorite;
  els.detailFav.setAttribute('aria-label', t('vault.favorite'));
  els.detailTrashed.hidden = !trashed;
  els.detailEmailWarning.hidden = !item.undeliveredEmail;
  els.btnDetailEdit.hidden = trashed || !isPassword;
  els.detailInApp.hidden = isPassword || trashed;
  // The full page shows every kind of item. Only what was shared stands in the app alone.
  const inApp = item.type === 'sharedItem';
  els.detailInApp.textContent = t(inApp ? 'detail.inApp' : 'detail.inFull');
  $('btn-detail-app-label').textContent = t(inApp ? 'detail.openApp' : 'detail.openFull');
  els.btnDetailApp.hidden = els.detailInApp.hidden || (inApp && !APP_URL);

  const matching = !trashed && isMatchingItem(item);
  const primaryUrl = safeWebUrl(item.url || item.websites?.[0] || '');
  els.btnDetailFill.hidden = !matching;
  els.btnDetailOpen.hidden = trashed || !primaryUrl;
  els.detailActions.hidden = els.btnDetailFill.hidden && els.btnDetailOpen.hidden && els.btnDetailApp.hidden;

  els.detailRowUsername.hidden = !isPassword;
  els.detailUsername.textContent = item.username || t('vault.noUsername');
  els.detailUsername.classList.toggle('is-empty', !item.username);
  els.btnDetailCopyUser.hidden = trashed || !item.username;
  els.detailRowPassword.hidden = !isPassword || trashed || Boolean(item.passkeyOnly);
  els.detailRowPasskey.hidden = !item.hasSiteKey;

  els.detailRowTotp.hidden = trashed || !item.hasTotp;
  els.btnDetailFillTotp.hidden = !(matching && item.hasTotp);
  if (!trashed && item.hasTotp) {
    els.detailTotpCode.textContent = '••• •••';
    els.detailTotpTimer.textContent = '';
    registerTotpTarget(item.id, els.detailTotpCode, els.detailTotpTimer);
  }

  els.detailNotesCard.hidden = trashed || !item.hasNotes;
  const folder = folderTitle(item.folderId);
  els.detailFolderCard.hidden = !folder;
  els.detailFolder.textContent = folder;

  els.detailWebsites.replaceChildren();
  const sites = [...new Set([item.url, ...(item.websites ?? [])].map(safeWebUrl).filter(Boolean))];
  els.detailWebsitesCard.hidden = sites.length === 0;
  for (const href of sites) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dir = 'ltr';
    link.textContent = href.replace(/^https?:\/\//, '').replace(/\/$/, '');
    link.addEventListener('click', () => recordUse(item.id));
    li.appendChild(link);
    els.detailWebsites.appendChild(li);
  }

  els.detailHealthCard.hidden = !isPassword || trashed || Boolean(item.passkeyOnly);
  if (!els.detailHealthCard.hidden) void loadDetailHealth(item.id);
  els.detailCard.hidden = [els.detailRowUsername, els.detailRowPassword, els.detailRowTotp, els.detailRowPasskey, els.detailHealthCard,
    els.detailWebsitesCard, els.detailNotesCard, els.detailFolderCard].every(row => row.hidden);
  els.btnDetailBack.focus();
}

async function loadDetailHealth(id) {
  els.detailHealth.replaceChildren();
  els.detailHealth.textContent = t('health.checking');
  els.detailHealth.dataset.health = '';
  const res = await sendBackgroundMessage('hirz:getItemHealth', { id });
  if (state.detail?.item?.id !== id) return;
  if (!res.ok) {
    if (res.errorKey === 'error.locked') {
      await handleBackgroundLocked();
      return;
    }
    els.detailHealthCard.hidden = true;
    return;
  }
  const issues = ['weak', 'reused', 'old', 'unknownAge'].filter(key => res.health?.[key]);
  els.detailHealth.textContent = '';
  if (!issues.length) {
    const pill = document.createElement('span');
    pill.className = 'health-pill is-good';
    pill.textContent = t('health.strong');
    els.detailHealth.appendChild(pill);
    return;
  }
  for (const key of issues) {
    const pill = document.createElement('span');
    pill.className = key === 'unknownAge' ? 'health-pill is-neutral' : 'health-pill is-bad';
    pill.textContent = t('health.' + key);
    els.detailHealth.appendChild(pill);
  }
}

async function revealDetailField(field, target, button) {
  const item = state.detail?.item;
  if (!item || state.busy) return;
  if (button.getAttribute('aria-pressed') === 'true') {
    target.textContent = MASK;
    target.classList.remove('is-revealed');
    setRevealState(button, false);
    return;
  }
  button.disabled = true;
  try {
    const res = await sendBackgroundMessage('hirz:getItemField', { id: item.id, field });
    if (state.detail?.item?.id !== item.id) return;
    if (!res.ok) {
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'error.passwordUnavailable'), true);
      return;
    }
    target.textContent = typeof res.value === 'string' && res.value ? res.value : '—';
    target.classList.add('is-revealed');
    setRevealState(button, true);
  } finally {
    button.disabled = false;
  }
}

async function handleMoveItem(item, folder) {
  closePopovers();
  if (state.busy) return;
  setBusy(true, 'save');
  try {
    const res = await sendBackgroundMessage('hirz:moveItem', { id: item.id, folderId: folder.id });
    if (!res.ok) {
      if (showPendingResponse(res)) return;
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'error.generic'), true);
      return;
    }
    await loadItems();
    showToast(t('move.done', { folder: folder.title }));
  } finally {
    setBusy(false);
  }
}

async function handleCreateFolder(event) {
  event.preventDefault();
  if (state.busy) return;
  const title = els.folderNameInput.value.trim();
  if (!title) {
    els.folderNameInput.focus();
    return;
  }
  setBusy(true, 'save');
  try {
    const res = await sendBackgroundMessage('hirz:createFolder', { title });
    if (!res.ok) {
      if (showPendingResponse(res)) return;
      if (res.errorKey === 'error.locked') {
        await handleBackgroundLocked();
        return;
      }
      showToast(t(res.errorKey || 'error.generic'), true);
      return;
    }
    els.folderNameInput.value = '';
    await loadItems({ render: false });
    selectView('folder', res.id);
    showToast(res.synced ? t('folder.created') : t('editor.savedOffline'));
  } finally {
    setBusy(false);
  }
}

function handleAddChoice(kind) {
  closePopovers();
  if (kind === 'password') {
    openAddEditor();
  } else if (kind === 'folder') {
    els.folderNameInput.value = '';
    setActivePanel('folder');
    els.folderNameInput.focus();
  } else {
    openFullscreen(`new-${kind}`); // Its form needs more room than the popup has.
  }
}

function openFullscreen(section = '') {
  if (typeof chrome === 'undefined' || typeof chrome?.tabs?.create !== 'function' || !chrome?.runtime?.getURL) return;
  const target = section ? `vault.html#${section}` : 'vault.html';
  void chrome.tabs.create({ url: chrome.runtime.getURL(target) })
    .then(() => globalThis.close?.())
    .catch(() => {});
}

function extractHost(item) {
  const raw = (item?.url || item?.websites?.[0] || '').trim();
  return parseMatchUrl(raw, { allowBareDomain: true })?.host || '';
}

function setButtonLabel(button, text) {
  if (!button) return;
  const label = button.querySelector?.('.btn-label');
  (label ?? button).textContent = text;
}

/** Letter-tile tone, matching the main app's per-site icon colors. */
function avatarTone(host) {
  const name = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!name) return 'violet';
  if (/(^|\.)amazon\.(com|ca|de|fr|it|es|in|ae|sa|co\.uk|co\.jp|com\.au)$/.test(name)) return 'amber';
  if (/(^|\.)(netflix|youtube)\.com$/.test(name)) return 'red';
  if (/(^|\.)(google|microsoft|facebook|paypal)\.com$/.test(name)) return 'blue';
  return ['blue', 'violet', 'green'][Array.from(name).reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 3];
}

const VALID_POPUP_FAVICON_RE = /^data:image\/(webp|png|jpeg|x-icon);base64,[A-Za-z0-9+/=]+$/;
const popupFaviconCache = new Map();

function chromeLocalFaviconUrl(rawUrl) {
  if (typeof chrome === 'undefined' || typeof chrome?.runtime?.getURL !== 'function') return null;
  const parsed = parseMatchUrl((rawUrl || '').trim(), { allowBareDomain: true });
  if (!parsed?.origin || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null;
  try {
    const url = new URL(chrome.runtime.getURL('/_favicon/'));
    url.searchParams.set('pageUrl', parsed.origin);
    url.searchParams.set('size', '32');
    return url.toString();
  } catch {
    return null;
  }
}

let faviconTokenSeq = 0;

function attachPopupFavicon(container, item, initialEl) {
  if (!container || !initialEl) return;
  const key = String(item?.id || item?.url || item?.websites?.[0] || '');
  const token = String(++faviconTokenSeq);
  container.dataset.faviconKey = key;
  container.dataset.faviconToken = token;
  const isCurrent = () => Boolean(state.appState?.unlocked) && container.dataset.faviconKey === key && container.dataset.faviconToken === token;
  const clearImg = () => {
    container.querySelector?.('.favicon-img')?.remove();
  };
  const showLetter = () => {
    if (!isCurrent()) return;
    clearImg();
    initialEl.hidden = false;
  };
  const showImg = (src, onError) => {
    if (!isCurrent()) return;
    clearImg();
    const img = document.createElement('img');
    img.className = 'favicon-img';
    img.alt = '';
    img.addEventListener('error', () => {
      if (!isCurrent() || !img.isConnected) return;
      onError();
    }, { once: true });
    img.src = src;
    initialEl.hidden = true;
    container.appendChild(img);
  };
  const tryChromeLocal = () => {
    if (!isCurrent()) return;
    const localUrl = chromeLocalFaviconUrl(item?.url || item?.websites?.[0] || '');
    if (!localUrl) return showLetter();
    showImg(localUrl, showLetter);
  };
  if (!state.appState?.unlocked) {
    clearImg();
    initialEl.hidden = false;
    return;
  }
  if (!item?.id) {
    tryChromeLocal();
    return;
  }
  const cached = popupFaviconCache.get(item.id);
  if (cached && VALID_POPUP_FAVICON_RE.test(cached)) {
    showImg(cached, tryChromeLocal);
    return;
  }
  if (popupFaviconCache.has(item.id)) {
    tryChromeLocal();
    return;
  }
  popupFaviconCache.set(item.id, null);
  void sendBackgroundMessage('hirz:getFavicon', { id: item.id }).then(res => {
    if (!isCurrent()) return;
    if (res?.ok && typeof res.favicon === 'string' && VALID_POPUP_FAVICON_RE.test(res.favicon)) {
      popupFaviconCache.set(item.id, res.favicon);
      showImg(res.favicon, tryChromeLocal);
    } else {
      tryChromeLocal();
    }
  });
}

function applyAvatarTone(avatar, host) {
  if (!avatar?.classList) return;
  for (const tone of ['blue', 'violet', 'green', 'amber', 'red', 'lime', 'white']) avatar.classList.remove(`tone-${tone}`);
  avatar.classList.add(`tone-${avatarTone(host)}`);
}

/** The badge of an item: the icon of its website or its letter, and for every other kind the drawing of its section. */
function setItemBadge(initialEl, item) {
  const badge = initialEl.parentElement;
  for (const old of badge?.querySelectorAll?.('.badge-icon, .favicon-img') ?? []) old.remove();
  for (const tone of ['blue', 'violet', 'green', 'amber', 'red', 'lime', 'white']) badge?.classList?.remove(`tone-${tone}`);
  const kind = item.type && item.type !== 'password' ? item.type : '';
  initialEl.hidden = Boolean(kind);
  if (!kind) {
    const host = extractHost(item);
    initialEl.textContent = getInitial(item.title, host);
    applyAvatarTone(badge, host);
    attachPopupFavicon(badge, item, initialEl);
    return;
  }
  const section = { sharedItem: 'shared', folder: 'folders' }[kind] ?? kind;
  // A late answer for the item that had this badge before must not draw over it.
  badge.dataset.faviconToken = '';
  badge.classList.add(`tone-${SECTIONS[section].tone}`);
  badge.appendChild(appIcon(`category-${kind === 'folder' ? 'folder' : section}`, 'badge-icon'));
}

function renderGeneratorOutput(value) {
  const output = els.generatorOutput;
  if (!output) return;
  output.replaceChildren();
  for (const run of String(value || '').match(/\d+|\D+/g) ?? []) {
    const part = document.createElement('span');
    if (/^\d/.test(run)) part.className = 'generated-digits';
    part.textContent = run;
    output.appendChild(part);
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

    if (field === 'password' || field === 'notes') {
      const copied = await copySecretWithAutoClear(secret, t(field === 'notes' ? 'field.notes' : 'field.password'), button);
      secret = '';
      if (copied) recordUse(item.id);
    } else {
      try {
        await navigator.clipboard.writeText(secret);
        secret = '';
        markButtonCopied(button);
        recordUse(item.id);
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
    if (await copySecretWithAutoClear(res.code, t('field.totp'), button)) recordUse(item.id);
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
      origin: state.activeTabOrigin,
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
    recordUse(item.id);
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
  const period = entry.period || 30;
  const pct = Math.max(0, Math.min(100, Math.round((entry.remainingSeconds / period) * 100)));
  for (const target of entry.targets) {
    target.codeEl.textContent = formatted;
    target.timerEl.textContent = remainingText;
    target.timerEl.classList.toggle('is-expiring', expiring);
    if (target.codeEl === els.detailTotpCode && els.detailTotpFill) {
      els.detailTotpFill.style.width = `${pct}%`;
      els.detailTotpFill.classList.toggle('is-expiring', expiring);
    }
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

function buildAccountCard(item, { isMatching = false, trashed = false } = {}) {
  const fragment = els.rowTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.account-card');
  const mainBtn = fragment.querySelector('.item-row-main');
  const initialEl = fragment.querySelector('.account-initial');
  const favEl = fragment.querySelector('.account-fav');
  const titleEl = fragment.querySelector('.account-title');
  const userEl = fragment.querySelector('.account-user');
  const badgeEl = fragment.querySelector('.row-badge');
  const actionsEl = fragment.querySelector('.item-row-actions');
  const fillBtn = fragment.querySelector('.fill-btn');
  const moreBtn = fragment.querySelector('.more-btn');

  const host = extractHost(item);
  setItemBadge(initialEl, item);
  if (item.favorite) {
    favEl.hidden = false;
    favEl.setAttribute('aria-label', t('vault.favorite'));
    card.classList.add('is-favorite');
  }
  if (isMatching) card.classList.add('is-matching');
  if (trashed) card.classList.add('is-trashed');

  titleEl.textContent = item.title;
  userEl.textContent = item.username || host || kindName(item);
  userEl.hidden = !userEl.textContent;
  badgeEl.hidden = !item.hasTotp || trashed;
  mainBtn.setAttribute('aria-label', [item.title, item.username || host].filter(Boolean).join(', '));
  mainBtn.addEventListener('click', () => openDetail(item, { trashed }));

  // A shared item is changed only in the app.
  if (item.type === 'sharedItem') {
    actionsEl.hidden = true;
    return fragment;
  }

  if (isMatching && state.activeTabId !== null) {
    card.classList.add('has-fill');
    const label = t('row.fill');
    fillBtn.setAttribute('aria-label', `${label}: ${item.title}`);
    fillBtn.title = label;
    fillBtn.addEventListener('click', () => void handleFillTab(item, 'login', fillBtn));
  } else {
    fillBtn.hidden = true;
  }

  const moreLabel = t('row.more');
  moreBtn.setAttribute('aria-label', `${moreLabel}: ${item.title}`);
  moreBtn.title = moreLabel;
  moreBtn.addEventListener('click', event => {
    event.stopPropagation();
    openRowMenu(item, moreBtn);
  });

  return fragment;
}

/** What an item is, for a row without a username or a website. */
function kindName(item) {
  if (item.type === 'sharedItem') return t('shared.item');
  if (item.hasSiteKey) return t('full.catPasskeys');
  return item.type && item.type !== 'password' ? t(`add.${item.type}`) : '';
}

function buildFolderCard(folder) {
  const count = [...state.items, ...state.otherItems].filter(item => item.folderId === folder.id).length;
  const fragment = els.rowTemplate.content.cloneNode(true);
  setItemBadge(fragment.querySelector('.account-initial'), { ...folder, type: 'folder' });
  fragment.querySelector('.account-title').textContent = folder.title;
  fragment.querySelector('.account-user').textContent = countText(count);
  fragment.querySelector('.item-row-actions').hidden = true;
  fragment.querySelector('.item-row-main').addEventListener('click', () => selectView('folder', folder.id));
  return fragment;
}

const countText = count => t(count === 1 ? 'list.count.one' : 'list.count.other', { count });

function sortItems(items) {
  const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '', state.lang);
  const sorted = [...items];
  if (state.sort === 'name') {
    sorted.sort(byTitle);
  } else if (state.sort === 'modified') {
    sorted.sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0) || byTitle(a, b));
  } else if (state.sort === 'favorites') {
    sorted.sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || byTitle(a, b));
  } else {
    sorted.sort((a, b) => (state.lastUsed.get(b.id) || 0) - (state.lastUsed.get(a.id) || 0) ||
      (b.modifiedAt || 0) - (a.modifiedAt || 0) || byTitle(a, b));
  }
  return sorted;
}

function currentViewItems() {
  const section = SECTIONS[state.view];
  if (section) return section.items();
  const all = [...state.items, ...state.otherItems];
  return state.view === 'folder' ? all.filter(item => item.folderId === state.folderId) : all;
}

function currentViewTitle() {
  if (state.view === 'folder') return folderTitle(state.folderId) || t('nav.folders');
  return SECTIONS[state.view] ? t(SECTIONS[state.view].title) : t('app.name');
}

function renderVaultList() {
  if (state.view === 'folder' && !state.folders.some(folder => folder.id === state.folderId)) {
    state.view = 'folders';
    state.folderId = '';
  }
  const home = state.view === 'vault';
  const trashed = state.view === 'trash';
  const needle = els.vaultSearch.value.trim().toLowerCase();
  const source = currentViewItems();
  const filtered = sortItems(source.filter(item => matchesQuery(item, needle)));
  const total = source.length;

  els.headerTitle.textContent = currentViewTitle();
  els.notificationsDot.hidden = !state.hasSyncConflict;
  renderFrame();

  if (needle) {
    els.vaultResultsMeta.textContent = t('vault.filteredCount', { shown: filtered.length, total });
  } else {
    els.vaultResultsMeta.textContent = countText(total);
  }

  const matchingPairs = !needle && home && state.activeTabOrigin
    ? findMatchingItems(state.activeTabOrigin, state.items)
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

  els.listMetaTitle.hidden = !home;
  $('list-meta').hidden = total === 0 || remaining.length === 0;

  els.vaultList.replaceChildren();
  if (filtered.length === 0) {
    els.vaultEmpty.hidden = false;
    const section = SECTIONS[state.view] ?? (home ? SECTIONS.password : { ...SECTIONS.folders, empty: 'folder.emptyTitle', note: 'folder.emptyDesc' });
    els.emptyIcon.className = `empty-icon tone-${section.tone}`;
    els.emptyIcon.replaceChildren(appIcon(`category-${{ vault: 'password', folder: 'folder', folders: 'folder' }[state.view] ?? state.view}`));
    if (total === 0) {
      els.emptyTitle.textContent = t(section.empty);
      els.emptyDesc.textContent = section.note ? t(section.note) : home || state.view === 'password' ? t('vault.emptyDescription') : '';
    } else {
      els.emptyTitle.textContent = t('vault.noMatchTitle');
      els.emptyDesc.textContent = t('vault.noMatchDescription');
    }
    return;
  }

  els.vaultEmpty.hidden = true;
  const batch = document.createDocumentFragment();
  const showLetterDividers = state.sort === 'name' && !needle;
  let lastLetter = '';
  for (const item of remaining) {
    if (showLetterDividers) {
      const letter = getInitial(item.title, extractHost(item));
      if (letter !== lastLetter) {
        lastLetter = letter;
        const divider = document.createElement('li');
        divider.className = 'letter-divider';
        divider.setAttribute('role', 'presentation');
        divider.textContent = letter;
        batch.appendChild(divider);
      }
    }
    batch.appendChild(state.view === 'folders' ? buildFolderCard(item) : buildAccountCard(item, { trashed }));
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
  showCodeStep(!signedIn && Boolean(state.appState.needsCode));
  els.viewUnlock.hidden = !signedIn || unlocked || silentQuickFill;
  if (els.viewQuickFillStatus) {
    els.viewQuickFillStatus.hidden = !silentQuickFill;
  }
  if (els.viewQuickPick) els.viewQuickPick.hidden = true;
  els.viewVault.hidden = !signedIn || !unlocked || state.quickFillActive;

  els.btnHeaderSync.hidden = !signedIn || silentQuickFill;
  els.btnLang.hidden = els.btnTheme.hidden = unlocked;
  const vaultChrome = signedIn && unlocked && !silentQuickFill;
  els.btnHeaderLock.hidden = !vaultChrome;
  els.btnNotifications.hidden = els.btnAddAccount.hidden = !vaultChrome;
  els.btnFullscreen.hidden = !vaultChrome || IS_TAB_VIEW;
  if (els.viewVault.hidden) els.topbar.hidden = false;

  if (!unlocked) {
    $('view-settings').hidden = true;
    $('settings-email').textContent = '';
    $('settings-sync-status').textContent = '';
    if (els.settingsVersion) els.settingsVersion.textContent = '';
    els.settingsAvatarWrap?.classList.remove('has-avatar');
    if (els.settingsAvatar) {
      els.settingsAvatar.removeAttribute('src');
      els.settingsAvatar.hidden = true;
    }
    if (els.settingsAvatarIcon) els.settingsAvatarIcon.removeAttribute('hidden');
    clearMaster('biometric-enroll-master', 'toggle-enroll-master');
  }
  if (signedIn && unlocked) {
    const minutes = String(state.appState.autoLockMinutes || 5);
    els.vaultAutolock.value = ALLOWED_AUTO_LOCK_SET.has(Number(minutes)) ? minutes : '5';

    const canBiometrics = state.biometricSupported;
    const bioEnabled = Boolean(state.appState.biometricEnabled);
    $('auto-copy-totp').checked = state.appState.autoCopyTotp !== false;
    $('passkeys-enabled').checked = state.appState.passkeysEnabled !== false;
    $('settings-email').textContent = state.appState.email || '';
    $('settings-sync-status').textContent = t('settings.lastSync', { time: formatSyncTime(state.lang, state.appState.lastSyncAt) });
    if (els.settingsVersion) {
      els.settingsVersion.textContent = globalThis.chrome?.runtime?.getManifest?.()?.version || '0.1.0';
    }
    renderNativeStatus();
    els.biometricBar.hidden = !canBiometrics && !bioEnabled;
    els.btnBiometricEnable.hidden = !canBiometrics || bioEnabled;
    els.biometricActiveRow.hidden = !bioEnabled;
    if (!canBiometrics || bioEnabled) {
      els.biometricEnrollForm.hidden = true;
      clearMaster('biometric-enroll-master', 'toggle-enroll-master');
    }

    if (!state.quickFillActive) {
      setActivePanel(state.activeTabPanel);
      renderVaultList();
      renderSidePanels();
    }
  } else if (signedIn) {
    clearVaultMemory();
    state.activeTabPanel = 'vault';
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
    if (state.lastUsed.size) {
      state.lastUsed.clear();
      void clearLastUsed();
    }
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
    state.activeTabOrigin = parsed?.origin || '';
    state.activeTabDomain = parsed?.host || '';
  } catch {
    state.activeTabId = QUICK_FILL_TAB_ID;
    state.activeTabOrigin = '';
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

let lastFollow = 0;

/**
 * The full view or the auto-lock time changed the shared session: show the same state here.
 * A sign-out sends two messages, locked and then signed out. Only the answer to the last one counts.
 */
async function followSession() {
  if (state.busy || !state.appState) return; // The popup draws its own changes.
  const mine = ++lastFollow;
  const before = state.appState;
  const res = await sendBackgroundMessage('hirz:getState');
  if (mine !== lastFollow || !res.ok || !res.state || state.busy) return;
  if (state.appState !== before) return followSession(); // The popup changed while it waited, so this answer can be old.
  if (before.unlocked === res.state.unlocked && before.signedIn === res.state.signedIn) return;
  state.autoBiometricSuppressed = true;
  clearSensitiveUiState();
  renderState(res.state);
  if (res.state.unlocked) await loadItems({ passive: true });
}

async function loadItems({ render = true, passive = false } = {}) {
  setBanner(els.vaultBanner, '', 'error');
  const res = await sendBackgroundMessage('hirz:listItems', { passive });
  if (!res.ok) {
    if (res.errorKey === 'error.locked') {
      await handleBackgroundLocked();
      return false;
    }
    setBanner(els.vaultBanner, t(res.errorKey || 'error.generic'), 'error');
    return false;
  }
  state.items = Array.isArray(res.items) ? res.items : [];
  state.otherItems = Array.isArray(res.otherItems) ? res.otherItems : [];
  state.shared = Array.isArray(res.shared) ? res.shared : [];
  state.folders = Array.isArray(res.folders) ? res.folders : [];
  state.trash = Array.isArray(res.trash) ? res.trash : [];
  state.hasSyncConflict = Boolean(res.hasSyncConflict);
  void sendBackgroundMessage('hirz:getAvatar').then(avatarRes => {
    if (!state.appState?.unlocked) return;
    if (avatarRes?.ok && typeof avatarRes.photo === 'string' && /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(avatarRes.photo)) {
      state.avatarPhoto = avatarRes.photo;
    } else {
      state.avatarPhoto = null;
    }
    if (typeof renderSidePanels === 'function') renderSidePanels();
  });
  if (res.hasSyncConflict) setBanner(els.vaultBanner, t('error.syncConflict'), 'error');
  if (state.detail) {
    const pool = state.detail.trashed ? state.trash : [...state.items, ...state.otherItems, ...state.shared];
    const fresh = pool.find(item => item.id === state.detail.item.id);
    if (fresh) state.detail.item = fresh;
    else state.detail = null;
  }
  if (state.activeTabPanel === 'detail' && !state.detail) setActivePanel('vault');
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
  state.editorReturn = 'vault';
  els.editorHeading.textContent = t('editor.addTitle');
  populateEditorFolders('');
  updateEditorAvatar('', els.editorUrlInput.value);
  if (els.btnEditorTrash) els.btnEditorTrash.hidden = true;
  const parsed = parseMatchUrl(state.activeTabOrigin);
  if (parsed) {
    els.editorTitleInput.value = state.activeTabDomain || parsed.hostname;
    els.editorUrlInput.value = parsed.origin;
    updateEditorAvatar(els.editorTitleInput.value, parsed.origin);
  }
  setActivePanel('editor');
  els.editorTitleInput.focus();
}

function populateEditorFolders(selectedId) {
  if (!els.editorFolderInput) return;
  els.editorFolderInput.replaceChildren();
  const none = document.createElement('option');
  none.value = '';
  none.textContent = t('full.noFolder');
  els.editorFolderInput.append(none);
  for (const folder of state.folders || []) {
    const opt = document.createElement('option');
    opt.value = folder.id;
    opt.textContent = folder.title || folder.id;
    els.editorFolderInput.append(opt);
  }
  els.editorFolderInput.value = selectedId || '';
}

function updateEditorAvatar(title, url) {
  if (!els.editorAvatar) return;
  const host = parseMatchUrl((url || '').trim(), { allowBareDomain: true })?.host || '';
  els.editorAvatar.querySelector?.('.favicon-img')?.remove();
  els.editorAvatar.textContent = getInitial(title || host, host);
  applyAvatarTone(els.editorAvatar, host);
  const initialSpan = document.createElement('span');
  initialSpan.className = 'account-initial';
  initialSpan.textContent = els.editorAvatar.textContent;
  els.editorAvatar.replaceChildren(initialSpan);
  if (!host) {
    els.editorAvatar.dataset.faviconKey = '';
    return;
  }
  const existing = state.editingId ? state.items.find(it => it.id === state.editingId) : null;
  const stub = existing && extractHost(existing) === host ? existing : { url: (url || '').trim(), websites: [] };
  attachPopupFavicon(els.editorAvatar, stub, initialSpan);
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
  state.editorReturn = state.activeTabPanel === 'detail' && state.detail?.item?.id === res.item.id ? 'detail' : 'vault';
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
  populateEditorFolders(res.item.folderId || '');
  updateEditorAvatar(res.item.title || '', res.item.url || '');
  if (els.btnEditorTrash) els.btnEditorTrash.hidden = false;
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
      folderId: els.editorFolderInput ? els.editorFolderInput.value : undefined,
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

    const returnTo = state.editorReturn;
    clearEditorFields();
    await loadItems({ render: false });
    if (returnTo === 'detail' && state.detail?.item?.id === res.id) {
      openDetail(state.detail.item);
    } else {
      state.detail = null;
      setActivePanel('vault');
    }
    renderVaultList();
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

function getWordOptions() {
  const count = Math.min(10, Math.max(3, Number(els.genWords.value) || 5));
  return {
    count,
    separator: ['-', '.', '_', ' '].includes(els.genSeparator.value) ? els.genSeparator.value : '-',
    uppercase: els.genWordUpper.checked,
    digits: els.genWordDigits.checked,
  };
}

function generatorBits() {
  if (state.generatorMode === 'words') return getWordOptions().count * 11;
  const opts = getGeneratorOptions();
  let alphabet = 0;
  if (opts.uppercase) alphabet += 26;
  if (opts.lowercase) alphabet += 26;
  if (opts.digits) alphabet += 10;
  if (opts.symbols) alphabet += 21;
  const activeCount = [opts.uppercase, opts.lowercase, opts.digits, opts.symbols].filter(Boolean).length;
  return alphabet > 0 ? Math.max(0, opts.length - activeCount + 1) * Math.log2(alphabet) : 0;
}

function updateGeneratorStrengthDisplay() {
  if (!els.generatorStrength) return;
  const bits = generatorBits();
  const rating = bits >= 64 ? 'strong' : bits >= 40 ? 'fair' : 'weak';
  els.generatorStrength.dataset.strength = rating;
  els.generatorStrength.textContent = t(`generator.${rating}`);
  if (els.generatorStrengthRow) els.generatorStrengthRow.dataset.strength = rating;
  if (els.generatorStrengthFill) els.generatorStrengthFill.dataset.strength = rating;
}

function setGeneratorMode(mode) {
  state.generatorMode = mode === 'words' ? 'words' : 'characters';
  const words = state.generatorMode === 'words';
  els.genModeCharacters.classList.toggle('is-active', !words);
  els.genModeCharacters.setAttribute('aria-pressed', String(!words));
  els.genModeWords.classList.toggle('is-active', words);
  els.genModeWords.setAttribute('aria-pressed', String(words));
  els.generatorCharacterOptions.hidden = words;
  els.generatorWordOptions.hidden = !words;
  void refreshGeneratedPassword();
}

async function refreshGeneratedPassword() {
  updateGeneratorStrengthDisplay();
  if (state.generatorMode === 'words') {
    const opts = getWordOptions();
    els.genWordsVal.textContent = String(opts.count);
    state.generatedPassword = generatePassphrase(opts);
    renderGeneratorOutput(state.generatedPassword);
    void pingActivityThrottled();
    return;
  }
  const opts = getGeneratorOptions();
  els.genLengthVal.textContent = String(opts.length);
  const res = await sendBackgroundMessage('hirz:generatePassword', opts);
  if (res.ok && typeof res.password === 'string' && state.generatorMode === 'characters') {
    state.generatedPassword = res.password;
    renderGeneratorOutput(res.password);
  }
}

let codeStepTimer;
function showCodeStep(on) {
  if (els.signinCodeForm.hidden === !on) return;
  els.signinCodeForm.hidden = !on;
  els.btnGoogleSignin.hidden = els.signinForm.hidden = $('signin-divider').hidden = on;
  els.signinCode.value = '';
  clearInterval(codeStepTimer);
  // The browser stops an idle background worker, and the started sign-in would be lost with it.
  if (on) codeStepTimer = setInterval(() => void sendBackgroundMessage('hirz:getState').catch(() => {}), 20_000);
}

async function handleSignInCode(event) {
  event.preventDefault();
  if (state.busy) return;
  const code = els.signinCode.value;
  els.signinCode.value = '';
  setBanner(els.signinBanner, '', 'error');
  setBusy(true, 'signin');
  try {
    const res = await sendBackgroundMessage('hirz:signInCode', { code });
    if (!res.ok) {
      showCodeStep(Boolean(res.needsCode));
      if (showPendingResponse(res)) return;
      const key = res.errorKey || 'access.emailFailed';
      setBanner(els.signinBanner, t(key), key === 'access.verificationSent' || key === 'access.pending' ? 'info' : 'error');
      return;
    }
    els.signinEmail.value = '';
    renderState(res.state);
    if (res.state?.unlocked) await loadItems();
    else els.unlockMaster.focus();
  } finally {
    setBusy(false);
    if (!els.signinCodeForm.hidden) els.signinCode.focus();
  }
}

async function handleSignInCancel() {
  await sendBackgroundMessage('hirz:cancelSignIn');
  setBanner(els.signinBanner, '', 'error');
  showCodeStep(false);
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
      if (res.needsCode) return showCodeStep(true);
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
      if (res.needsCode) return showCodeStep(true);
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
    applyAvatarTone(avatar, extractHost(item));
    attachPopupFavicon(avatar, item, initial);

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
        origin: state.activeTabOrigin,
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

  if (state.activeTabId === null || !state.activeTabOrigin) {
    if (state.quickFillActive) revealFullVault();
    return;
  }
  const pendingRes = await sendBackgroundMessage('hirz:consumePendingFill', { tabId: state.activeTabId });
  if (!pendingRes.ok || !pendingRes.hasPending || pendingRes.origin !== state.activeTabOrigin) {
    if (state.quickFillActive) revealFullVault();
    return;
  }

  const matches = findMatchingItems(state.activeTabOrigin, state.items);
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
    origin: state.activeTabOrigin,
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
    let shouldFocusMaster = false;
    try {
      const result = await unlockWithFingerprint(sendBackgroundMessage, state.appState?.biometricProvider);
      if (!result.ok) {
        const unsupported = result.errorKey === 'passkey.unsupported';
        if (unsupported) state.biometricSupported = false;
        if (state.quickFillActive) exitQuickFillToUnlock();
        else if (unsupported) renderState(state.appState);
        shouldFocusMaster = true;
        setBanner(els.unlockError, t(result.errorKey), 'error');
        return;
      }
      const nextState = result.state ?? (await sendBackgroundMessage('hirz:getState')).state;
      state.lastActivityPingAt = Date.now();
      if (state.quickFillActive) setQuickFillStatus('filling');
      renderState(nextState ?? { ...state.appState, unlocked: true });
      await loadItems({ render: !state.quickFillActive });
      await maybeFulfillPendingAutofill();
      if (!els.viewVault.hidden) els.vaultSearch.focus();
    } finally {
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
  clearMaster('biometric-enroll-master', 'toggle-enroll-master');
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
  clearMaster('pending-master', 'toggle-pending-master');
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
  clearMaster('pending-master', 'toggle-pending-master');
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
  clearMaster('pending-master', 'toggle-pending-master');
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
    await savePopupPrefs({ language, theme, sort: state.sort });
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
    $('btn-settings-back').focus();
  });
  $('btn-settings-change-master')?.addEventListener('click', () => showToast(t('full.settingsChangeMasterHint')));
  $('btn-settings-import')?.addEventListener('click', () => showToast(t('full.settingsImportHint')));
  $('btn-settings-export')?.addEventListener('click', () => showToast(t('full.settingsExportHint')));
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

  els.signinCodeForm.addEventListener('submit', event => void handleSignInCode(event));
  els.btnSigninCancel.addEventListener('click', () => void handleSignInCancel());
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
    clearMaster('biometric-enroll-master', 'toggle-enroll-master');
    els.biometricEnrollMaster.focus();
  });

  els.btnBiometricCancel.addEventListener('click', () => {
    clearMaster('biometric-enroll-master', 'toggle-enroll-master');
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

  for (const [toggle, input] of MASTER_EYES) {
    $(toggle).addEventListener('click', () => setPasswordVisibility($(input), $(toggle), $(input).type === 'password'));
  }

  els.toggleEditorPassword.addEventListener('click', () => {
    const show = els.editorPasswordInput.type === 'password';
    setPasswordVisibility(els.editorPasswordInput, els.toggleEditorPassword, show);
  });

  els.toggleEditorTotp.addEventListener('click', () => {
    const show = els.editorTotpInput.type === 'password';
    setPasswordVisibility(els.editorTotpInput, els.toggleEditorTotp, show);
  });

  for (const button of [els.btnAddAccount, els.btnSectionAdd]) {
    button.addEventListener('click', event => {
      event.stopPropagation();
      openPopover(els.menuAdd, button);
    });
  }
  for (const entry of document.querySelectorAll('[data-app-only]')) entry.hidden = !APP_URL;
  for (const entry of document.querySelectorAll('[data-open-app]')) entry.addEventListener('click', () => openExternal(APP_URL));
  els.btnDetailApp.addEventListener('click', () => {
    const item = state.detail?.item;
    if (item?.type === 'sharedItem') openExternal(APP_URL);
    else if (item) openFullscreen(`item-${item.id}`);
  });
  for (const button of document.querySelectorAll('[data-fullscreen]')) {
    button.hidden = IS_TAB_VIEW;
    button.addEventListener('click', () => openFullscreen({ generator: 'generator', settings: 'settings' }[state.activeTabPanel] ?? (state.view === 'trash' ? 'trash' : '')));
  }
  for (const card of document.querySelectorAll('.category-card')) card.addEventListener('click', () => selectView(card.dataset.category));
  for (const button of document.querySelectorAll('[data-close-sheet]')) {
    button.addEventListener('click', () => {
      const anchor = state.openPopover?.anchor;
      closePopovers();
      anchor?.focus?.();
    });
  }

  for (const option of els.menuAdd.querySelectorAll?.('[data-add]') ?? []) {
    option.addEventListener('click', () => handleAddChoice(option.dataset.add));
  }

  els.btnEditorCancel.addEventListener('click', () => {
    const returnTo = state.editorReturn;
    clearEditorFields();
    if (returnTo === 'detail' && state.detail) openDetail(state.detail.item, { trashed: state.detail.trashed });
    else setActivePanel('vault');
  });

  els.btnNotifications.addEventListener('click', () => {
    setActivePanel('notifications');
    $('btn-notifications-back').focus();
  });
  els.btnHome.addEventListener('click', () => openRoot('vault'));
  els.btnBrowse.addEventListener('click', () => openRoot('browse'));
  els.btnTools.addEventListener('click', () => openRoot('tools'));
  els.btnAccount.addEventListener('click', () => openRoot('account'));
  $('tool-generator').addEventListener('click', () => {
    setActivePanel('generator');
    $('btn-generator-back').focus();
  });
  for (const id of ['btn-section-back', 'btn-detail-back', 'btn-generator-back', 'btn-notifications-back', 'btn-folder-back', 'btn-settings-back']) {
    $(id).addEventListener('click', goBack);
  }
  $('btn-notifications-sync').addEventListener('click', () => void handleSync());
  $('btn-account-lock').addEventListener('click', () => void handleQuickLock());
  $('btn-account-signout').addEventListener('click', () => void handlePendingAction());
  els.folderForm.addEventListener('submit', event => void handleCreateFolder(event));
  els.btnFullscreen.addEventListener('click', () => openFullscreen(''));

  els.vaultSort.addEventListener('change', () => {
    state.sort = SORT_MODES.has(els.vaultSort.value) ? els.vaultSort.value : 'lastUsed';
    void savePopupPrefs({ language: state.lang, theme: state.theme, sort: state.sort });
    renderVaultList();
  });

  const withRowItem = run => () => {
    const item = state.rowMenuItem;
    closePopovers();
    if (item) run(item);
  };
  els.rowMenuOpen.addEventListener('click', withRowItem(item => {
    recordUse(item.id);
    openExternal(safeWebUrl(item.url || item.websites?.[0] || ''));
  }));
  els.rowMenuCopyUser.addEventListener('click', withRowItem(item => void handleCopyField(item, 'username', els.rowMenuCopyUser)));
  els.rowMenuCopyPass.addEventListener('click', withRowItem(item => void handleCopyField(item, 'password', els.rowMenuCopyPass)));
  els.rowMenuCopyTotp.addEventListener('click', withRowItem(item => void handleCopyTotp(item, els.rowMenuCopyTotp)));
  els.rowMenuCopyNote.addEventListener('click', withRowItem(item => void handleCopyField(item, 'notes', els.rowMenuCopyNote)));
  els.rowMenuEdit.addEventListener('click', withRowItem(item => void openEditorForItem(item.id)));
  const handleRowMutationError = async res => {
    if (showPendingResponse(res)) return true;
    if (res?.errorKey === 'error.locked') {
      await handleBackgroundLocked();
      return true;
    }
    showToast(t(res?.errorKey || 'error.generic'), true);
    return true;
  };
  if (els.rowMenuRemoveFolder) {
    els.rowMenuRemoveFolder.addEventListener('click', withRowItem(async item => {
      const res = await sendBackgroundMessage('hirz:moveItem', { id: item.id, folderId: '' });
      if (!res.ok) return void handleRowMutationError(res);
      await loadItems({ render: true });
      showToast(t('full.removedFromFolder'));
    }));
  }
  if (els.rowMenuTrash) {
    els.rowMenuTrash.addEventListener('click', withRowItem(async item => {
      const res = await sendBackgroundMessage('hirz:trashItem', { id: item.id });
      if (!res.ok) return void handleRowMutationError(res);
      await loadItems({ render: true });
      showToast(t('full.movedToTrash'));
    }));
  }
  if (els.rowMenuRestore) {
    els.rowMenuRestore.addEventListener('click', withRowItem(async item => {
      const res = await sendBackgroundMessage('hirz:restoreItem', { id: item.id });
      if (!res.ok) return void handleRowMutationError(res);
      await loadItems({ render: true });
      showToast(t('full.restoredFromTrash'));
    }));
  }
  if (els.editorTitleInput) {
    els.editorTitleInput.addEventListener('input', () => updateEditorAvatar(els.editorTitleInput.value, els.editorUrlInput?.value || ''));
  }
  if (els.editorUrlInput) {
    els.editorUrlInput.addEventListener('input', () => updateEditorAvatar(els.editorTitleInput?.value || '', els.editorUrlInput.value));
  }
  if (els.btnEditorTrash) {
    els.btnEditorTrash.addEventListener('click', async () => {
      if (!state.editingId || state.busy) return;
      const res = await sendBackgroundMessage('hirz:trashItem', { id: state.editingId });
      if (!res.ok) return void handleRowMutationError(res);
      clearEditorFields();
      state.detail = null;
      await loadItems({ render: true });
      setActivePanel('vault');
      showToast(t('full.movedToTrash'));
    });
  }
  els.rowMenuMove.addEventListener('click', event => {
    event.stopPropagation();
    const item = state.rowMenuItem;
    const anchor = state.openPopover?.anchor;
    closePopovers();
    if (!item || !anchor) return;
    if (!state.folders.length) {
      showToast(t('move.empty'), true);
      return;
    }
    renderMoveMenu(item);
    openPopover(els.menuMove, anchor);
  });

  els.btnDetailEdit.addEventListener('click', () => {
    if (state.detail && !state.detail.trashed) void openEditorForItem(state.detail.item.id);
  });
  els.btnDetailFill.addEventListener('click', () => {
    if (state.detail) void handleFillTab(state.detail.item, 'login', els.btnDetailFill);
  });
  els.btnDetailFillTotp.addEventListener('click', () => {
    if (state.detail) void handleFillTab(state.detail.item, 'totp', els.btnDetailFillTotp);
  });
  els.btnDetailOpen.addEventListener('click', () => {
    const item = state.detail?.item;
    const url = item && safeWebUrl(item.url || item.websites?.[0] || '');
    if (!url) return;
    recordUse(item.id);
    openExternal(url);
  });
  els.btnDetailCopyUser.addEventListener('click', () => {
    if (state.detail) void handleCopyField(state.detail.item, 'username', els.btnDetailCopyUser);
  });
  els.btnDetailCopyPass.addEventListener('click', () => {
    if (state.detail) void handleCopyField(state.detail.item, 'password', els.btnDetailCopyPass);
  });
  els.btnDetailCopyTotp.addEventListener('click', () => {
    if (state.detail) void handleCopyTotp(state.detail.item, els.btnDetailCopyTotp);
  });
  els.btnDetailCopyNotes.addEventListener('click', () => {
    if (state.detail) void handleCopyField(state.detail.item, 'notes', els.btnDetailCopyNotes);
  });
  els.btnDetailReveal.addEventListener('click', () => void revealDetailField('password', els.detailPassword, els.btnDetailReveal));
  els.btnDetailRevealNotes.addEventListener('click', () => void revealDetailField('notes', els.detailNotes, els.btnDetailRevealNotes));

  els.genModeCharacters.addEventListener('click', () => setGeneratorMode('characters'));
  els.genModeWords.addEventListener('click', () => setGeneratorMode('words'));
  for (const control of [els.genWords, els.genSeparator, els.genWordUpper, els.genWordDigits]) {
    control.addEventListener(control === els.genWords ? 'input' : 'change', () => void refreshGeneratedPassword());
  }

  document.addEventListener('click', event => {
    const open = state.openPopover;
    if (!open || typeof open.menu.contains !== 'function') return;
    if (open.menu.contains(event.target) || open.anchor.contains?.(event.target)) return;
    closePopovers();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (state.openPopover) {
      const anchor = state.openPopover.anchor;
      closePopovers();
      anchor?.focus?.();
      event.preventDefault();
    } else if (!$('pending-dialog').open && !els.viewVault.hidden && !(event.target === els.vaultSearch && els.vaultSearch.value) && goBack()) {
      event.preventDefault();
    }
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
      origin: state.activeTabOrigin,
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
  onSessionChanged(() => void followSession());
}

async function init() {
  state.autoBiometricAttempted = false;
  state.autoBiometricSuppressed = false;
  state.biometricUnlockInFlight = null;
  collectElements();
  bindEvents();

  document.body?.classList?.toggle('is-tab', IS_TAB_VIEW);
  const [savedPrefs, stateRes, webauthnSupported, lastUsed] = await Promise.all([
    loadPopupPrefs(),
    sendBackgroundMessage('hirz:getState'),
    detectBiometricPrfSupport(),
    loadLastUsed(),
    detectActiveTab(),
  ]);
  state.lastUsed = lastUsed instanceof Map ? lastUsed : new Map();
  state.sort = SORT_MODES.has(savedPrefs?.sort) ? savedPrefs.sort : 'lastUsed';
  els.vaultSort.value = state.sort;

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
