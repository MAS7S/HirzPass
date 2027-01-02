import {
  accountScope, activateAccount, activeAccount, currentAccount, currentScope, expectsSession, forgetAccount, hasAccountList,
  isAnySignedIn, isOtherAccountActive, keepAccount, leaveNote, markLoggedOut, mustChooseAccount, noteDeletion, noteRefusal, onAccountsChanged,
  rememberAccount, savedAccount, savedAccounts, settingName, takeNote, withAccountsLock,
} from './accounts.js';
import { bindEyes, hidePasswords, nameEyes, withEye } from './eye-field.js';
import { createAccountPages } from './account-pages.js';
import { createWideLayout, placeSubmit } from './wide-layout.js';
import { initials, markPage, renderFolders, timeAgo } from './laptop-frame.js';
import { createWideSettings } from './wide-settings.js';
import { createWindowFrame } from './window-frame.js';
import { dropAutofillSnapshot, keepAutofillSnapshotOf } from './autofill-snapshot.js';
import { bindSignIn, keepSignIn } from './sign-in.js';
import { connectCardReader, formatCardExpiry } from './editor-card.js';
import { createEditorExtras } from './editor-extras.js';
import { contactFields, documentFields } from './item-types.js';
import { avatarId, coverId, smallPhoto, thumbnail, loadPreview, removePreview, savePreview } from './avatar.js';
import { parseTotp, verificationCode, verificationPeriod } from './totp.js';
import { holdToSelect, keysToCopy, pressToCopy } from './press-copy.js';
import { bindPressEffect } from './press-effect.js';
import { androidIconPackage, providerSiteIcon, safeWebsite } from './site-icons.js';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { badgeOf, browseSections, documentIcon, renderWorkspaceCards } from './workspace.js';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { accountCount, applyLanguage, language, loadLanguage, number, setLanguage, t } from './i18n.js';
import { VaultUiError } from './errors.js';
import { googleWindowOpen, withGoogleWindow } from './google-window.js';
import { credentialFeedback, isRevokedSession } from './auth-feedback.js';
import { createVaultPasskey, isVaultPasskeyUsable, readVaultPasskey, removeVaultPasskey, supportsPasskeys, verifyVaultDevice } from './crypto/passkey.js';
import {
  findAutoQuickUnlockCandidate, hasAutoQuickUnlockCandidate, isVaultOwnedBy, untilStopped, quickUnlockError,
  shouldAutoQuickUnlock, shouldKeepSplashOnHidden, vaultOwner,
} from './crypto/quick-unlock.js';
import { CryptoSession } from './crypto/session.js';
import { siteAlgorithm, siteClient, siteResponse } from './crypto/site-passkey.js';
import { vaultAttempts } from './crypto/attempts.js';
import {
  completedRotationPatch, hasOldRecoveryCode, isRecoveryHeaderCurrent, needsNewRecoveryCode, remoteVaultPatch,
  sameUnlockState, shownCodeStatus,
} from './crypto/vault-revision.js';
import { bindRecoveryInput } from './recovery-code.js';
import { earlierSettings, settingOf } from './vault-settings.js';
import { openVaultStore, sameEnvelope, sameHeader } from './storage/vault-store.js';
import {
  backupLock, chooseBackupDirectory, requestBackupPermission, exportEncryptedSnapshot, saveDeviceBackup,
  supportsDeviceBackup,
} from './storage/device-backup.js';
import { endBackgroundSync, keepBackgroundSync } from './sync/background.js';
import { createLiveWatch, keepWatch } from './sync/live.js';
import { createRetry } from './sync/retry.js';
import { firstPlace, furtherPlace, samePlace, vaultPlace } from './sync/place.js';
import { reached, synchronize, uploadWaiting } from './sync/replica.js';
import { accountExists, endSession, savedScopes, savedSession } from './sync/sessions.js';
import { firebaseOptions, useEmulators } from './config.js';
import { host } from './host.js';
import { CSV_TEMPLATE, IMPORT_BROWSERS, IMPORT_MANAGERS } from './import/sources.js';
import { clearParsedImports, decodeImportBytes, detectImportDuplicates, MAX_IMPORT_FILE_BYTES, parseImportFile } from './import/importers.js';
import { fetchHibpRange } from './crypto/hibp.js';
import { createNavigation } from './navigation.js';
import { pageScroller, startPhoneScroll } from './phone-scroll.js';
import { linkedApps, mergeAutofillChange } from './autofill-save.js';
import { appendPasswordHistory } from './crypto/password-history.js';
import { createSharePackage, openSharePackage, SHAREABLE_TYPES } from './crypto/sharing.js';
import {
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_ITEM, MAX_ITEM_ATTACHMENTS_BYTES,
  reassembleAttachmentChunks, sanitizeAttachmentName, sanitizeMimeType, splitAttachmentIntoChunks, toBase64,
} from './crypto/attachments.js';
import { deleteGeneratorHistory, readGeneratorHistory } from './tools/generator-history.js';
import { createPasswordGenerator } from './tools/password-generator.js';
import { createTwoStep } from './two-step.js';
import { usesUndeliveredEmail } from './tools/undelivered-email.js';
import { contactCountryOptions, generateContactIdentity } from './tools/contact-identity.js';
import {
  computeEmergencyGrantState, createEmergencyKit, initiateEmergencyGrantRequest, openEmergencyKit,
} from './tools/emergency-access.js';
import { findDueDocumentReminders, getDocumentReminderState, normalizeReminderDays } from './storage/document-reminders.js';
import { findExpiredTrashRows, findLegacyTrashRows, trashDaysRemaining } from './storage/trash.js';
import { groupLetter } from './storage/list-order.js';
import { getBackupHealthState } from './storage/backup-health.js';

const desktop = isTauri();
let legacyPending = false; // The vault of the first Windows version. It has no owner either.
let legacySkipped = false; // The user asked for a new vault instead.
const offersLegacy = () => desktop && legacyPending && !legacySkipped && !selectedId;

const el = id => document.getElementById(id);
const encoder = new TextEncoder();
const devicePlugin = registerPlugin('HirzDevice');
const android = Capacitor.getPlatform() === 'android';
const splash = el('unlock-splash');
// Until the server has answered, there is no page to show for the account that is signed in.
let startFailed = false;
// The saved vaults could not be read. Then the page says so and offers nothing else, above all no new vault.
let storageFailed = false;
const awaitsApproval = () => Boolean(firebaseOptions) && !startFailed && !mayUnlock() && !session && !accountsPage;
const showSplash = visible => { splash.style.display = visible || awaitsApproval() ? 'grid' : 'none'; };
// A sign-in has just ended on the page before this one, so the user has not chosen a vault yet.
const justSignedIn = takeNote('hirz.signed-in') !== null;
let automaticUnlock = true;
let autoUnlockActive = false;
let passwordUnlock = false; // The master password is opening a vault, so nothing opens one by itself meanwhile.
let starting = true; // Another page of the extension may have the vault open, so the unlock screen waits for that answer.
let noSession = false; // It is certain that nobody is signed in here.
let windowsSessionLocked = false;
async function runAutoQuickUnlock() {
  autoUnlockActive = true;
  try {
    showSplash(true);
    await unlockWithDevice({ automatic: true });
  } finally {
    autoUnlockActive = false;
    showSplash(false);
  }
}
/** Shows the vault that another page of the browser extension has open already. It asks for nothing again. */
async function openShared() {
  if (session || passkeyRequest || passwordUnlock || accountsPage) return false;
  const ticket = generation;
  const worker = await host.openVault();
  if (!worker) return false;
  const uid = user?.uid ?? cachedApproval(null)?.uid;
  const owner = uid && `${firebaseOptions.projectId}:${uid}`;
  const item = owner && (await store.profiles()).find(value =>
    value.header.vaultId === worker.vaultId && !value.rotation && isVaultOwnedBy(value, owner));
  const named = item && await readLocalName(worker, item);
  if (!named || ticket !== generation || session || passwordUnlock) {
    worker.release();
    return false;
  }
  worker.hold();
  automaticUnlock = false;
  lastActivity = 0;
  activate(worker, named);
  showSplash(false);
  await showItems();
  void runSync();
  return true;
}
async function resumeVault() {
  if (passwordUnlock) return;
  if (host.openVault && await openShared().catch(() => false)) return;
  if (accountsPage && !session) return showSplash(false); // Choosing an account comes before unlocking one.
  const chosen = profiles.find(item => item.id === selectedId);
  const usable = canQuickUnlock(chosen) && !choosing;
  const blocked = !mayUnlock();
  const buttonHidden = el('passkey-unlock').hidden;
  if (autoUnlockActive || !shouldAutoQuickUnlock({
    hidden: document.hidden,
    automaticUnlock,
    passkeyRequest,
    desktop,
    windowsSessionLocked,
    session,
    usable,
    buttonHidden,
  })) {
    if (passkeyRequest || !document.hidden) automaticUnlock = false;
    if (!passkeyRequest && !autoUnlockActive && !shouldKeepSplashOnHidden({
      hidden: document.hidden,
      automaticUnlock,
      blocked,
      desktop,
      windowsSessionLocked,
      session,
      supportsPasskeys: supportsPasskeys(),
      usable,
      buttonHidden,
    })) {
      showSplash(false);
    }
    return;
  }
  automaticUnlock = false;
  await runAutoQuickUnlock();
}
// The settings of the open vault. Without one, every setting has its default.
let vaultSettings;
let settingsBeingSaved = 0;
const preference = name => settingOf(vaultSettings, name);
const settingChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('hirz-vault-settings') : undefined;
const authenticatorEnabled = () => preference('authenticator') === 'true';
const autolockChoices = [1, 5, 15, 30];
const clipboardChoices = [5, 15, 30, 60];
function duration(key, choices, fallback) {
  const value = Number(preference(key));
  return choices.includes(value) ? value : fallback;
}
const idleMs = () => duration('autolock', autolockChoices, 5) * 60_000;
const copyMs = () => duration('clipboardDelay', clipboardChoices, 15) * 1_000;
let tab = 'home', collection = 'password', folder = '', draftItem;
let selecting = false, visibleRows = [], sectionRows = [];
const selectedRows = new Set();
let bulkRemoval;
let lastUsed = {};
let notificationsOpen = false;
let accountsPage = '', accountsTitle = 'accounts.add';
const collectionSorts = new Map();
const collectionSortKey = () => tab === 'home' ? 'home' : folder || collection;
const collectionSort = () => collectionSorts.get(collectionSortKey()) ?? { mode: 'title', direction: 1 };
let historyViewRow, historyRevealAll = false, historyViewRequest = 0;
let sharedFilter = 'all', healthFilter = 'all', pendingEditorFiles = [];
let shareJob, activeManageShareRow, activeAttachRow;
const dialogs = [...document.querySelectorAll('dialog')];
const editor = el('record-form');
const authForm = el('sync-form');
const manageForm = el('manage-form');
const cloudVaultsForm = el('cloud-vaults-form');
const windowFrame = createWindowFrame(desktop);
const placeSettings = createWideSettings(el('wide-settings'));
const layout = createWideLayout({ allowed: !android, dialogs, bar: el('laptop-frame'), changed: wideChanged });
startPhoneScroll();
const navigation = createNavigation({
  dialogs,
  current: currentPage,
  show: showPage,
  scrolled: () => pageScroller().scrollTop,
  mode: { on: () => selectingItems(), end: () => stopSelecting() },
  dialogsChanged: top => {
    if (top !== el('editor')) cardReader?.stop();
    holdPage(Boolean(top));
    layout.dialogsChanged(top);
    windowFrame.follow(top);
  },
});

/** The parts of a page that stand in another place on a wide window. Their order is also the order of the Tab key. */
function wideChanged(wide) {
  placeSettings(wide);
  placeSubmit(el('unlock-submit'), el('confirm-field'), document.querySelector('.auth-end'), wide);
  // Side by side, the button that does it stands last, as in every small box.
  const signOut = el('session-sheet-submit').parentElement;
  if (wide) signOut.append(el('session-sheet-submit'));
  else signOut.prepend(el('session-sheet-submit'));
  placeLaptopParts(wide);
  // The laptop menu has no title, so its words are written like titles. A phone keeps its own words.
  for (const [type, title] of [['id', 'editor.documentTitle.id'], ['license', 'editor.documentTitle.license'], ['other', 'laptop.documentOther']]) {
    const label = el('choose-document').querySelector(`[data-document-type=${type}] [data-i18n]`);
    label.dataset.i18n = wide ? title : `document.${type}`;
    label.textContent = t(label.dataset.i18n);
  }
  windowFrame.apply(wide);
  renderAccounts();
  if (!session) return;
  selecting = false;
  if (wide && tab === 'profile') setTab('home');
  renderWorkspace();
  renderRows();
}

/** On a wide window the header and the account menu hold the same controls that a phone has on its pages. */
function placeLaptopParts(wide) {
  const search = el('search').closest('label');
  const hero = document.querySelector('.profile-hero'), menu = document.querySelector('.profile-menu');
  el('search').dataset.i18nPlaceholder = wide ? 'laptop.search' : 'account.searchPlaceholder';
  el('search').placeholder = t(el('search').dataset.i18nPlaceholder);
  if (wide) {
    el('laptop-start').append(el('notifications-open'), el('profile-settings'));
    el('laptop-search').append(search);
    el('laptop-account').before(el('cloud'));
    el('collection-actions').prepend(el('home-options'));
    el('account-menu').prepend(hero, menu);
    el('history-box').append(el('password-history-view'));
  } else {
    for (const id of ['account-menu', 'history-box', 'vault-tip-page']) if (el(id).open) el(id).close();
    el('notifications-view').before(el('password-history-view'));
    document.querySelector('.top-actions').prepend(el('cloud'), el('notifications-open'), el('home-options'));
    el('workspace-toolbar').prepend(search);
    el('profile-panel').append(hero, menu);
    el('switch-account').after(el('profile-settings'));
  }
}

/** Keep the page still while a dialog or menu is open over it. */
function holdPage(hold) {
  const { classList, clientWidth } = document.documentElement;
  if (hold === classList.contains('page-held')) return;
  // Where the scroll bar takes up room, leave that room so the page does not shift sideways.
  classList.toggle('scrollbar-space', hold && innerWidth > clientWidth);
  classList.toggle('page-held', hold);
}

let store, storeOpening, connection, authUser, user, session, profile, draft, removal;
function ensureStore() {
  if (store) return Promise.resolve(store);
  storeOpening ??= openVaultStore().then(opened => {
    store = opened;
    return opened;
  }, error => {
    storeOpening = undefined;
    throw error;
  });
  return storeOpening;
}
let accessCheck = 0;
let accessRequest;
let accessPending = false;
let accessAdmin = false;
let accessRemoval; // The person that the open confirmation is about, with the row in the list.
let profiles = [], rows = [];
let rowsRead = false; // Until the rows of an open vault are read, nobody knows whether it is empty.
let selectedId = '', filter = '', generation = 0, renderVersion = 0;
let lastActivity = 0, idleTimer, noticeTimer, copyTimer, clipboard, noticeKey = '';
const notice = el('notice');
const noticeHome = notice.parentElement;
let syncTask, passkeyRequest, backupTask, backupIssue, maintenance, recoveryCopyTimer, replacementCode;
let cloudRepair, cloudLinkActive = false;
let watchedAccount, watchedPlace, vaultWatch;
const liveWatch = createLiveWatch();
/** The full check of the account and the vault. Changes arrive through the live watches, and a failure is tried again sooner. */
const REGULAR_CHECK = 300_000;
/** A vault that opens this long after the last check asks for one, so that it never opens on an old answer. */
const FRESH_CHECK = 25_000;
const syncRetry = createRetry(), checkRetry = createRetry();
let checkedAt = 0, refusalChecked = false;
// Done by the first check after that the server answers: reading all deleted marks, and uploading what waits in closed vaults.
let marksRead, closedUploadsDue = false;
let shownCursor; // How far the list on this page goes. Another page of the same vault can have read further already.
/** Uses the saved settings of a vault, here and in the copies of its entry that this page holds. */
function useVaultSettings(id, settings) {
  profiles = profiles.map(item => item.id === id ? { ...item, settings } : item);
  if (profile?.id !== id || settingsBeingSaved) return; // A newer change is already in use, and is saved next.
  profile = { ...profile, settings };
  vaultSettings = settings;
}

/** Changes one setting of the open vault, and of no other. */
async function savePreference(name, value) {
  if (!profile) return;
  const { id } = profile;
  const before = vaultSettings;
  vaultSettings = { ...before, [name]: String(value) };
  settingsBeingSaved++;
  const saving = store.updateProfile(id, current => ({ settings: { ...current.settings, [name]: String(value) } }))
    .finally(() => { settingsBeingSaved--; });
  try {
    const next = await saving;
    useVaultSettings(id, next.settings);
    settingChanges?.postMessage({ id, settings: next.settings });
  } catch {
    if (profile?.id !== id) return;
    vaultSettings = { ...vaultSettings, [name]: settingOf(before, name) };
    renderVaultSettings();
    message('error.generic');
  }
}

/** A vault from before it had its own settings keeps those that it used until now. */
const keepEarlierSettings = item => store.updateProfile(item.id, current => current.settings ? {}
  : { settings: earlierSettings(vaultOwner(current)?.split(':').pop()) });

const credentialChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('hirz-vault-credentials') : undefined;
const attemptUnlock = vaultAttempts(() => localStorage, navigator.locks);
let totpRequest, hideRecordCode;
let recordFolderName = ''; // As the open item shows it.
let browserCopyRevision = 0;
let breachedAccounts = new Map();
let pendingImportEntries = [];
let trashPurgeActive = false;
let emptyTrashMode = false;
const requireTotpVerification = () => preference('totpVerification') === 'true';

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function button(text, handler, className = '') {
  const result = node('button', text, className);
  result.type = 'button';
  result.addEventListener('click', handler);
  return result;
}

function message(key = '', shown = 4200) {
  clearTimeout(noticeTimer);
  noticeKey = key;
  const owner = key ? [...document.querySelectorAll('dialog:modal')].at(-1) : null;
  const parent = owner ?? noticeHome;
  if (notice.parentElement !== parent) parent.append(notice);
  notice.textContent = key ? t(key) : '';
  notice.hidden = !key;
  if (key) noticeTimer = setTimeout(() => message(), shown);
}

function errorKey(error, fallback = 'error.generic') {
  const raw = error?.message ?? '';
  if (/^vault authentication failed$/.test(raw)) return 'error.wrongMaster';
  if (/at least 15/.test(raw)) return 'error.masterLength';
  if (/too large|length is out of range/.test(raw)) return 'error.inputLength';
  if (/8 to 256|select at least one/.test(raw)) return 'error.generator';
  if (raw === 'Unsupported account format.') return 'error.unsupportedAccount';
  if (/encoding|invalid vault JSON|format version/.test(raw)) return 'error.invalidBackup';
  if (credentialFeedback(error?.code) || error?.code === 'auth/invalid-email') return 'error.syncCredentials';
  if (error?.code === 'auth/email-already-in-use') return 'error.emailInUse';
  if (error?.code === 'auth/weak-password') return 'error.weakSyncPassword';
  if (error?.name === 'QuotaExceededError') return 'error.quota';
  if (error instanceof VaultUiError) return error.key;
  if (raw === 'vault is locked') return 'error.locked';
  return fallback;
}

function cloudErrorMessage(error) {
  if (typeof error?.code === 'string') {
    return [error.code, error.message].filter(Boolean).join(' — ');
  }
  if (error instanceof VaultUiError) return t(error.key);
  if (typeof error === 'string') return t(error);
  return error?.message || t(errorKey(error, 'error.sync'));
}

async function action(form, run, trigger = form?.querySelector('button[type=submit], button:not([type])'), describeError) {
  if (trigger?.disabled) return;
  const feedback = form?.querySelector('.form-message');
  if (feedback) feedback.textContent = '';
  if (trigger) trigger.disabled = true;
  try {
    await run();
  } catch (error) {
    const key = errorKey(error);
    if (feedback && form.closest('dialog')?.open) feedback.textContent = describeError ? describeError(error) : t(key);
    else if (key !== 'error.locked') message(key);
  } finally {
    if (trigger) trigger.disabled = false;
  }
}

/** A vault without an owner is shown to every account and belongs to none, until its master password opens it. */
const isOwnerless = item => Boolean(desktop || firebaseOptions) && !vaultOwner(item);

/** Quick unlock proves who uses the device, not whose vault it is. */
const canQuickUnlock = item => isVaultPasskeyUsable(item?.passkey) && !isOwnerless(item);

function profileLabel(item) {
  const name = vaultName(item);
  return isOwnerless(item) ? t('vault.unknownOwner', { name }) : name;
}

function vaultName(item) {
  if (item.name) return item.name;
  if (item.nameEnvelope) {
    // Two vaults that never opened here would look the same.
    const several = profiles.filter(value => value.nameEnvelope && !value.name && !isOwnerless(value)).length > 1;
    return several ? unopenedName(item.cloudCreated ?? item.created, item.header.vaultId) : t('vault.nameLocked');
  }
  return unopenedName(item.created, item.id);
}

function unopenedName(created, id) {
  const date = created ? new Intl.DateTimeFormat(language(), { dateStyle: 'medium' }).format(created) : '';
  return t('vault.profile', { date, id: id.slice(0, 5) });
}

function requireAccess() {
  if ((desktop || firebaseOptions) && !user) throw new VaultUiError('access.required');
  return user ? connection.identity(user) : undefined;
}

/**
 * The account that the server approved on this device before, until it answers again. A vault of this account may
 * open meanwhile, with the device or with the master password, and locks again when the server refuses.
 */
function approvedOwner() {
  if (!firebaseOptions || user || noSession || currentAccount()?.out) return undefined;
  const uid = cachedApproval(authUser)?.uid;
  return uid && `${firebaseOptions.projectId}:${uid}`;
}

/** Whether the unlock screen may show: the account is known, or the chosen vault belongs to the one approved before. */
function mayUnlock() {
  if (user || !(desktop || firebaseOptions)) return true;
  const owner = approvedOwner();
  const chosen = profiles.find(item => item.id === selectedId);
  // Right after a sign-in, the user chooses a vault first when there is more than one.
  return Boolean(owner && chosen && isVaultOwnedBy(chosen, owner) && !chosen.rotation
    && !(justSignedIn && (profiles.length !== 1 || hasLegacy())));
}

/** Whether the account is still the one for which an unlock began. */
const isStillOwner = owner => mayUnlock() && unlockOwner() === owner;
/** The account whose vault opens now. */
const unlockOwner = () => !user && mayUnlock() && approvedOwner() || requireAccess();

function cachedApproval(account, active) {
  const key = settingName(`approval.${firebaseOptions.projectId}`);
  try {
    if (active === true) localStorage.setItem(key, account.uid);
    if (active === false && localStorage.getItem(key) === account.uid) localStorage.removeItem(key);
    const uid = localStorage.getItem(key);
    return uid && (!account || account.uid === uid) ? { uid } : null;
  } catch {
    return null;
  }
}

async function checkAccess(account) {
  const ticket = ++accessCheck;
  accessPending = Boolean(account);
  if (desktop) renderLocked();
  if (!account) {
    return ticket === accessCheck && account === authUser;
  }
  checkedAt = Date.now();
  if (!user && el('sync').open) renderCloud();
  let allowed = false;
  let reason = 'error.syncOffline';
  let refused = false;
  let admin = false;
  let answered = false;
  try {
    if (navigator.onLine) {
      if (accessRequest?.account !== account) {
        const request = { account };
        request.result = connection.access(account).finally(() => {
          if (accessRequest === request) accessRequest = undefined;
        });
        accessRequest = request;
      }
      const access = await accessRequest.result;
      allowed = access.approved;
      refused = access.approved === false;
      admin = access.admin;
      answered = true;
      if (ticket !== accessCheck || account !== authUser) return false;
      cachedApproval(account, allowed);
      if (!refusalChecked) checkRetry.reset();
      if (allowed) void keepBackgroundSync(firebaseOptions.projectId, account);
    } else {
      allowed = Boolean(cachedApproval(account));
    }
  } catch (error) {
    if (ticket !== accessCheck || account !== authUser) return false;
    if (isRevokedSession(error.code)) {
      cachedApproval(account, false);
      updateAuth(null, false);
      await endBackgroundSync(account.uid).catch(() => {}); // The server refuses this sign-in there too.
      await connection.signOut(account).catch(() => {});
      return false;
    }
    if (['permission-denied', 'unauthenticated'].includes(error.code)) {
      reason = 'access.pending';
      cachedApproval(account, false);
    } else {
      // No answer is not a refusal: offline, or a passing error of the server. The approval saved here counts until the next check.
      allowed = Boolean(cachedApproval(account));
      checkRetry.later(checkAgain);
    }
  }
  if (ticket !== accessCheck || account !== authUser) return false;
  if (refused) leaveNote('hirz.sign-in-note', 'access.pending'); // Ending its session can already open the sign-in page.
  if (refused && await dropRefused(account.uid).catch(() => false)) {
    turnAway('access.pending');
    return false;
  }
  if (ticket !== accessCheck || account !== authUser) return false;
  accessPending = false;
  accessAdmin = admin;
  if (!accessAdmin) for (const id of ['remove-access', 'manage-access']) if (el(id).open) el(id).close();
  if (!allowed) {
    stopPasskeyRequest();
    user = undefined;
    lock('access.required'); // Also a vault that opened on this device before the answer.
    watchVault(undefined);
    if (refused) {
      // The vaults stay here. The account can sign in again once it is approved.
      await withAccountsLock(() => endAccountSession(account.uid, 'accounts.logOutUnsure')).catch(() => {});
      noteRefusal(account.uid);
      reason = 'access.pending';
    }
    turnAway(reason);
    return false;
  }
  const firstApproval = !user;
  user = account;
  watchVault(user);
  if (navigator.onLine) await reconcileDeletedVaults(account, answered && marksRead !== account);
  if (answered) marksRead = account;
  if (navigator.onLine) await reconcileVaultHeaders(account).catch(() => {});
  if (ticket !== accessCheck || account !== authUser) return false;
  await reloadProfiles(firstApproval && !session, true); // The user may be typing the password of this vault already.
  if (firstApproval && session) renderWorkspace();
  if (firstApproval && !session && justSignedIn && (hasLegacy() || ownVaults().length !== 1) && !passkeyRequest) chooseVault();
  renderConnection();
  if (el('sync').open) renderCloud();
  void runSync();
  if (answered && closedUploadsDue) {
    closedUploadsDue = false;
    void uploadClosedVaults(account);
  }
  return ticket === accessCheck && account === authUser;
}

/** The sign-in page takes over, and says why. When other accounts are saved here, the user chooses one of them. */
function turnAway(reason) {
  const adding = ['add', 'password'].includes(accountsPage); // Another account is just signing in.
  if (adding || mustChooseAccount()) {
    takeNote('hirz.sign-in-note');
    if (adding) return message(reason, 15_000);
    chooseOrSignIn();
    return message(reason, 15_000);
  }
  leaveNote('hirz.sign-in-note', reason);
  openSignInAfterLogOut();
}

const hasLegacy = () => desktop && legacyPending;
const ownVaults = () => profiles.filter(item => !isOwnerless(item));

/** Opens the page where the user chooses one of the vaults here, or gets another one. */
function chooseVault() {
  choosing = true;
  creatingAnother = false;
  selectedId = '';
  renderLocked();
}

/** The cloud vault of the open vault, or of the chosen one on the locked page, and otherwise the first. Only this one is watched. */
function placeInUse(account) {
  const item = profile ?? profiles.find(value => value.id === selectedId);
  return vaultPlace(account.uid, item?.cloud === connection.identity(account) ? item : undefined);
}

/** Looks at the vaults of the cloud vault in use, or once at `all` of this device. The others wait until they are chosen. */
async function reconcileDeletedVaults(account, all = false) {
  const cloud = connection.identity(account);
  const linked = (await store.profiles()).filter(item => (item.cloud ?? item.linking) === cloud
    && (all || samePlace(vaultPlace(account.uid, item), placeInUse(account))));
  const checks = new Map();
  for (const item of linked) {
    const id = item.header.vaultId;
    if (!checks.has(id)) checks.set(id, connection.isVaultDeleted(account.uid, id).catch(() => false));
  }
  for (const item of linked) {
    const id = item.header.vaultId;
    if (!await checks.get(id) || user !== account) continue;
    if (profile?.id === item.id && maintenance) continue;
    if (profile?.id === item.id || selectedId === item.id && !session) lock('error.vaultDeleted');
    const removed = await store.removeProfileIf(item.id, current =>
      current.header.vaultId === id && (current.cloud ?? current.linking) === cloud);
    if (removed) removeLocalVaultActivity(item.id);
    if (removed) await removePreview(item.id).catch(() => {});
    if (removed) await removeVaultPasskey(removed.passkey, removed.id).catch(() => {});
    if (removed && android) await devicePlugin.invalidateFillSnapshot({ profile: item.id, forget: true }).catch(() => {});
  }
}

async function reloadProfiles(selectLatest = false, keepChosen = Boolean(passkeyRequest)) {
  const current = () => user ? connection.identity(user) : approvedOwner();
  const identity = current();
  const available = await store.profiles();
  if (identity !== current()) return;
  profiles = available.filter(item => !(desktop || firebaseOptions)
    || (Boolean(identity) && (isOwnerless(item) ? Boolean(user) : vaultOwner(item) === identity)))
    .sort((a, b) => isOwnerless(a) - isOwnerless(b) || b.created - a.created);
  const nextId = profiles[0]?.id ?? '';
  if (selectLatest && !(keepChosen && profiles.some(item => item.id === selectedId))) {
    selectedId = nextId;
  } else if (selectedId && !profiles.some(item => item.id === selectedId)) {
    selectedId = '';
  }
  if (user && !session && !profiles.length && !hasLegacy() && !creatingAnother) choosing = true;
  renderLocked();
}

/** Also on the locked page: a vault then opens with the header that is here already, without waiting for the server. */
function watchVault(account) {
  const place = account && placeInUse(account);
  if (watchedAccount === account && samePlace(watchedPlace, place)) return;
  vaultWatch?.stop();
  watchedAccount = account;
  watchedPlace = place;
  vaultWatch = account && keepWatch((changed, ended) => connection.observeVault(place, changed, ended), {
    failed: error => noticeRefusal(error, !samePlace(place, firstPlace(account.uid))),
    changed: exists => void (async () => {
      if (!exists) await reconcileDeletedVaults(account); // Another device may have deleted it.
      await reconcileVaultHeaders(account);
      if (!exists && account === user) await reloadProfiles();
    })().catch(() => {}),
  });
}

async function applyRemoteVault(item, remote, account) {
  const cloud = connection.identity(account);
  if (user !== account || (maintenance && profile?.id === item.id)) return item;
  const expected = remoteVaultPatch(item, remote, cloud);
  if (!expected.header) {
    const open = profile?.id === item.id;
    if (open && sameHeader(item.header, remote.header) && !sameUnlockState(profile, item)) {
      lock('vault.credentialsChanged');
    }
    // An open vault picks up a change to the recovery code alone at its next unlock.
    if (open || !Object.keys(expected).length) return item;
  }
  let rotated;
  const updated = await store.updateProfile(item.id, current => {
    if (user !== account || (maintenance && profile?.id === item.id) || !sameHeader(item.header, current.header)) return {};
    const patch = remoteVaultPatch(current, remote, cloud);
    if (patch.header) rotated = current;
    return patch;
  });
  if (profile?.id === item.id && !sameUnlockState(profile, updated)) lock('vault.credentialsChanged');
  if (rotated) invalidateLocalUnlock(rotated);
  return updated;
}

function invalidateLocalUnlock(previous) {
  credentialChanges?.postMessage(previous.id);
  void removeVaultPasskey(previous.passkey, previous.id).catch(() => {});
  if (android) void devicePlugin.invalidateFillSnapshot({ profile: previous.id }).catch(() => {});
}

async function reconcileVaultHeaders(account) {
  if (!account || account !== user || !navigator.onLine) return;
  const cloud = connection.identity(account);
  const place = placeInUse(account);
  const linked = (await store.profiles()).filter(item => item.cloud === cloud && !item.rotation
    && samePlace(vaultPlace(account.uid, item), place));
  if (!linked.length || account !== user) return;
  const remote = await connection.getVault(place);
  for (const item of linked) await applyRemoteVault(item, remote, account);
  // The sync of the open vault reads its new name. An own new name is on its way already.
  if (account === user && session && profile?.cloud === cloud && !profile.nameEdit && remote.nameEnvelope
    && samePlace(vaultPlace(account.uid, profile), place) && !sameEnvelope(profile.nameEnvelope, remote.nameEnvelope)) void runSync();
  if (account === user) await reloadProfiles();
}

async function freshUnlockProfile(id, requireServerHeader = false) {
  const item = (await store.profiles()).find(value => value.id === id);
  if (!item) throw new VaultUiError('error.missingLocal');
  const account = user;
  if (requireServerHeader && (item.cloud || item.linking)) {
    requireCloudAccount(item, account);
    if (!item.cloud) throw new VaultUiError('error.cloudMismatch');
  }
  if (!item.rotation && navigator.onLine && account && item.cloud === connection.identity(account)) {
    try {
      const remote = await connection.getVault(vaultPlace(account.uid, item));
      const updated = await applyRemoteVault(item, remote, account);
      if (requireServerHeader && (account !== user || !isRecoveryHeaderCurrent(updated, remote.header))) {
        throw new VaultUiError('vault.credentialsChanged');
      }
      return updated;
    } catch (error) {
      // Rules that do not know further vaults refuse this one, which says nothing about the account. The sync asks about that.
      const unknown = item.further && error.code === 'permission-denied'
        || error.key === 'error.vaultDeleting'; // Its deletion stopped half way, and only the open vault can finish it.
      if (requireServerHeader || !unknown &&
        (error.code !== 'unavailable' && error.key !== 'error.cloudSyncFormat' && navigator.onLine)) throw error;
    }
  }
  return item;
}

async function prepareOpenedVault(worker, item, owner, ticket) {
  await verifyUnlockState(item);
  const named = await readLocalName(worker, item);
  if (!sameUnlockState(item, named)) throw new VaultUiError('vault.credentialsChanged');
  if (ticket !== generation || !owner || named.owner === owner) return named;
  if (!vaultOwner(named) && named.released) {
    // Its cloud copy went with the account it belonged to, so everything counts as new here.
    const snapshot = await store.list(item.id);
    const retained = await worker.call('reseed', snapshot);
    if (ticket !== generation) return named;
    await store.detachProfile(item.id, named.header, snapshot, retained);
  }
  const owned = await store.updateProfile(item.id, current => {
    if (vaultOwner(current) && vaultOwner(current) !== owner) throw new VaultUiError('access.required');
    return { owner, released: undefined };
  });
  profiles = profiles.map(value => value.id === owned.id ? owned : value);
  return owned;
}

async function verifyUnlockState(item) {
  const latest = (await store.profiles()).find(value => value.id === item.id);
  if (!sameUnlockState(item, latest)) {
    await reloadProfiles();
    throw new VaultUiError('vault.credentialsChanged');
  }
}

credentialChanges?.addEventListener('message', () => {
  const current = profile;
  if (current && !maintenance) {
    void verifyUnlockState(current).catch(error => {
      if (profile?.id === current.id && error.key === 'vault.credentialsChanged') lock(error.key);
    });
  } else if (!current) {
    void reloadProfiles().catch(() => {});
  }
});

let lockInitials = '';
// The user asked for another vault, so Back returns to the one that was chosen before.
let creatingAnother = false;
let choosing = false; // The page with the vaults of the account. Nothing opens before the user chooses.
let vaultBefore; // Empty for the vault of the first Windows version.

/** One line of the list that the vault field opens. */
function vaultOption(name, chosen, choose) {
  const row = button('', () => {
    el('vault-picker').close();
    if (!chosen) choose();
  }, 'sheet-action');
  const label = node('span', name);
  label.dir = 'auto';
  row.append(label);
  if (chosen) {
    row.setAttribute('aria-current', 'true');
    const mark = node('span', '', 'icon icon-symbol-check-circle');
    mark.setAttribute('aria-hidden', 'true');
    row.append(mark);
  }
  return row;
}

function renderLocked() {
  if (user && watchedAccount === user) watchVault(user); // Another vault may be chosen now.
  const waitsForServer = Boolean(firebaseOptions) && !user;
  const blocked = storageFailed || !mayUnlock() || waitsForServer && starting;
  const early = !blocked && waitsForServer; // Only opening the chosen vault works before the server has answered.
  const choice = choosing && !blocked && !session;
  const migrating = !choice && offersLegacy();
  const creating = !choice && !selectedId && !migrating;
  if (!creating) creatingAnother = false;
  const recoveryProfile = profiles.find(item => item.id === selectedId);
  const quickUnlock = !blocked && !choice && !creating && !migrating && supportsPasskeys()
    && !recoveryProfile?.rotation && canQuickUnlock(recoveryProfile);
  el('unlock-form').hidden = blocked || choice;
  el('storage-problem').hidden = !storageFailed;
  el('vault-choice').hidden = !choice;
  if (choice) renderVaultChoice();
  el('passkey-unlock').hidden = !quickUnlock;
  namePasskeyButton();
  for (const id of ['recover-vault', 'vault-more', 'new-vault', 'import', 'lock-forget', 'lock-logout']) el(id).inert = early;
  el('import').hidden = blocked;
  el('recover-vault').hidden = blocked || !recoveryProfile?.recovery || Boolean(recoveryProfile.rotation);
  const unlocking = !blocked && !choice && !creating && !migrating;
  el('vault-more').hidden = !unlocking;
  el('download-vault').hidden = !connection;
  const account = currentAccount()?.email || user?.email || '';
  el('shell').classList.toggle('unlock-layout', !session);
  // Cloud sync has no other place on these: no account yet, or the vault of the first Windows version.
  el('shell').classList.toggle('start-layout', (blocked && !storageFailed || migrating) && !session);
  el('shell').classList.toggle('choose-layout', choice);
  el('shell').classList.toggle('create-layout', creating && !blocked && !session);
  // The unlock screen keeps its other choices on Switch account. The other lock screens show them.
  const choices = ['new-vault', 'import'].map(el);
  el(unlocking || choice ? 'lock-options' : 'lock-actions').append(...choices);
  for (const button of choices) button.classList.toggle('link', !unlocking && !choice);
  if (creating) el('unlock-form').append(el('import'));
  el('lock-forget').hidden = !recoveryProfile;
  el('lock-forget').dataset.i18n = recoveryProfile && isOwnerless(recoveryProfile) ? 'vault.deleteOld' : 'vault.forget';
  el('lock-forget').textContent = t(el('lock-forget').dataset.i18n);
  const here = profiles.length + Number(desktop && legacyPending);
  el('create-back').hidden = blocked || !creating || !here && !user;
  el('profile-picker').textContent = recoveryProfile ? profileLabel(recoveryProfile) : t(migrating ? 'vault.legacyTitle' : 'vault.new');
  const options = el('profile-options');
  options.replaceChildren(...profiles.map(item => vaultOption(profileLabel(item), item.id === selectedId, () => selectVault(item.id))));
  if (desktop && legacyPending && !early) options.append(vaultOption(t('vault.legacyTitle'), migrating, () => selectVault('')));
  if (!early) options.append(vaultOption(t('vault.new'), creating, openNewVault));
  // One vault needs no picker. An old vault without an owner always shows its name, because it may not be theirs.
  el('profile-field').hidden = blocked || here < 2 && !(recoveryProfile && isOwnerless(recoveryProfile));
  el('lock-title').textContent = storageFailed ? t('storage.title') : blocked ? t('app.name') : choice ? t('vault.choose') : migrating ? t('vault.legacyTitle') : creating ? t('vault.createTitle') : t('vault.unlockTitle');
  el('lock-caption').textContent = migrating ? t('vault.legacyDescription') : creating
    ? t('vault.createDescription') : '';
  el('lock-caption').hidden = blocked || choice || unlocking;
  el('master-label').dataset.i18n = migrating ? 'vault.master' : 'unlock.master';
  el('master-label').textContent = t(el('master-label').dataset.i18n);
  el('confirm-label').dataset.i18n = 'unlock.confirm';
  el('confirm-label').textContent = t('unlock.confirm');
  el('unlock-submit').textContent = migrating ? t('vault.legacyImport') : creating ? t('vault.create') : t('unlock.submit');
  el('unlock-submit').hidden = blocked || choice;
  el('vault-name-field').hidden = !creating;
  el('vault-name').disabled = !creating;
  el('confirm-field').hidden = !creating;
  el('master-confirm').required = creating;
  el('master').autocomplete = creating ? 'new-password' : 'current-password';
  el('new-vault').hidden = blocked || !(profiles.length || migrating) || creating;
  const accounts = savedAccounts();
  el('accounts-open').hidden = !accounts.length && !unlocking && !choice && !creating;
  el('lock-logout').hidden = !authUser && !early || !unlocking && !choice;
  // Two letters of the address stand in for a photo.
  const [first = '', second = ''] = account;
  lockInitials = first.toUpperCase() + second;
  void lockedPhoto(recoveryProfile, blocked);
  el('lock-email').textContent = account || (unlocking && recoveryProfile ? profileLabel(recoveryProfile) : '');
  el('access-management').hidden = !accessAdmin || Boolean(session);
  el('lock-account').hidden = blocked || !account && !unlocking && !choice || migrating && accounts.length < 2 && !accessAdmin;
  nameEyes();
}

/** One line of a card on the page for choosing a vault. */
function choiceRow(name, icon, choose) {
  const row = button('', choose);
  const mark = node('span', '', `icon ${icon}`);
  mark.setAttribute('aria-hidden', 'true');
  const label = node('span', name);
  label.dir = 'auto';
  row.append(mark, label);
  return row;
}

function renderVaultChoice() {
  const here = profiles.map(item => choiceRow(profileLabel(item), 'icon-symbol-lock', () => selectVault(item.id)));
  if (hasLegacy()) here.push(choiceRow(t('vault.legacyTitle'), 'icon-symbol-lock', () => selectVault('')));
  el('vault-choice-here').replaceChildren(...here);
  el('vault-choice-here').hidden = !here.length;
}

function renderConnection() {
  const synced = profile?.cloud && user && connection?.identity(user) === profile.cloud;
  const state = navigator.onLine ? (synced ? 'sync' : 'local') : 'offline';
  el('cloud').dataset.state = state;
  el('cloud').title = `${t('sync.title')} · ${t(`status.${state}`)}`;
}

function showVaultName(name) {
  el('current-vault-name').textContent = name ?? '';
  el('current-vault-name').hidden = !name;
}

async function readLocalName(worker, item) {
  if (!item.nameEnvelope || item.nameEdit) return item;
  const name = await worker.call('openName', item.header.vaultId, item.nameEnvelope);
  return store.updateProfile(item.id, current => sameEnvelope(current.nameEnvelope, item.nameEnvelope) && !current.nameEdit
    ? { name } : {});
}

function activate(worker, item) {
  stopPasskeyRequest(); // A late answer must find nothing to open.
  session = worker;
  profile = item;
  rowsRead = false;
  vaultSettings = item.settings ?? earlierSettings(vaultOwner(item)?.split(':').pop());
  if (!item.settings) {
    void keepEarlierSettings(item).then(next => useVaultSettings(item.id, next.settings)).catch(() => {});
  }
  renderVaultSettings();
  void applyScreenshotPreference().catch(() => message('preference.screenshotsFailed'));
  try {
    lastUsed = JSON.parse(localStorage.getItem('hirz.last-used.' + item.id)) ?? {};
    readGeneratorHistory(item.id);
  } catch {
    lastUsed = {};
  }
  selectedId = item.id;
  ++generation;
  el('shell').dataset.view = 'unlocked';
  el('shell').classList.remove('unlock-layout', 'start-layout', 'create-layout', 'choose-layout');
  creatingAnother = choosing = false;
  if (user) keepAccount(user.uid);
  showAccountsPage('');
  el('unlock-form').reset();
  showVaultName(item.name);
  activity();
  setTab('home');
  navigation.start();
  renderConnection();
  const shown = shownCodeStatus(item);
  if (shown === 'active') {
    void updateShownCode(item.id, () => undefined).catch(() => {});
    showRecoveryStatus('recovery.nowActive');
  } else if (shown === 'unsure') showRecoveryStatus('recovery.unsure');
  else if (shown === 'inactive' || needsNewRecoveryCode(item)) openRecoveryReset();
  twoStep.resume();
  if (user) {
    watchVault(user);
    void uploadClosedVaults(user);
  }
  if (user && Date.now() - checkedAt > FRESH_CHECK) checkAgain();
}

function lock(reason = '') {
  if (android) void devicePlugin.lockFillMemory?.().catch(() => {});
  if (android && reason === 'vault.credentialsChanged' && profile) {
    void devicePlugin.invalidateFillSnapshot({ profile: profile.id }).catch(() => {});
  } else if (android && !['vault.locked', 'vault.idle', 'pagehide'].includes(reason)) {
    void dropAutofillSnapshot().catch(() => {}); // The next start tries again.
  }
  const old = session;
  navigation.clear();
  stopPasskeyRequest();
  totpRequest?.abort();
  filePickerPending = false;
  clearTimeout(filePickerTimer);
  backupIssue = undefined;
  session = undefined;
  profile = undefined;
  liveWatch.stop();
  shownCursor = undefined;
  syncRetry.reset();
  if (preference('screenshots') === 'true') void applyScreenshotPreference(false).catch(() => {});
  vaultSettings = undefined;
  ++generation;
  ++renderVersion;
  rows = [];
  rowsRead = false;
  searches.clear();
  visibleRows = [];
  sectionRows = [];
  selecting = false;
  selectedRows.clear();
  bulkRemoval = undefined;
  notificationsOpen = false;
  passwordGenerator.reset();
  el('notifications-list').replaceChildren();
  lastUsed = {};
  collectionSorts.clear();
  historyViewRow = undefined;
  historyRevealAll = false;
  historyViewRequest++;
  sharedFilter = 'all';
  healthFilter = 'all';
  pendingEditorFiles = [];
  shareJob = undefined;
  activeManageShareRow = undefined;
  activeAttachRow = undefined;
  el('fill-choices').replaceChildren();
  clearRecordView();
  el('password-history-view').hidden = true;
  el('history-account-header').replaceChildren();
  el('history-list').replaceChildren();
  el('history-empty').hidden = true;
  el('shared-filters').hidden = true;
  el('vault-empty').hidden = true;
  for (const section of document.querySelectorAll('[data-empty]')) section.hidden = true;
  el('documents-reminders').hidden = true;
  el('documents-reminders').replaceChildren();
  el('old-emails-list').replaceChildren();
  el('emergency-contacts-list').replaceChildren();
  el('emergency-kit-results').replaceChildren();
  el('manage-share-list').replaceChildren();
  el('attachments-list').replaceChildren();
  twoStep.suspend();
  editorExtras.clear();
  el('editor-attachments-list').replaceChildren();
  el('share-output').hidden = true;
  el('share-package-text').value = '';
  el('share-key-text').value = '';
  photoProfile = undefined;
  renderPhoto('');
  el('item-content').replaceChildren();
  draft = undefined;
  draftItem = undefined;
  clearRecoveryCode();
  el('health-results').replaceChildren();
  el('active-account').textContent = '';
  el('laptop-folder-list').replaceChildren();
  el('vault-kinds').replaceChildren();
  removal = undefined;
  emptyTrashMode = false;
  trashPurgeActive = false;
  breachedAccounts.clear();
  clearParsedImports(pendingImportEntries);
  if (el('import-passwords-file')) el('import-passwords-file').value = '';
  el('import-preview-list').replaceChildren();
  el('import-preview').hidden = true;
  el('import-confirm-btn').hidden = true;
  el('breach-results').replaceChildren();
  el('breach-status').textContent = '';
  el('verify-backup-result').textContent = '';
  el('verify-backup-result').classList.remove('verify-ok');
  el('backup-reminder').hidden = true;
  el('trash-empty-group').hidden = true;
  filter = '';
  clearTimeout(idleTimer);
  el('search').value = '';
  el('remove-caption').textContent = '';
  el('list-heading').textContent = '';
  for (const id of ['records', 'categories', 'comparison']) el(id).replaceChildren();
  for (const dialog of dialogs) if (dialog.open) dialog.close();
  // Signing in to another account needs nothing from this vault, and a lock must not interrupt it.
  const adding = ['add', 'password'].includes(accountsPage);
  for (const form of document.forms) if (!adding || !el('account-add-page').contains(form)) form.reset();
  el('shell').dataset.view = 'locked';
  el('shell').classList.remove('collection-layout', 'home-layout', 'overview-layout', 'browse-overview', 'section-empty-layout', 'folder-layout', 'notifications-layout', 'tool-record-layout', 'profile-layout', 'vault-empty-layout');
  renderLocked();
  renderConnection();
  showAccountsPage(adding ? accountsPage : mustChooseAccount() ? 'switch' : '');
  if (adding) navigation.start(currentPage());
  void old?.close();
  void clearClipboard();
  message(reason);
  if (accountsPage) {
    showSplash(false);
  } else if (reason === 'vault.idle' || (document.hidden && reason === 'vault.locked')) {
    automaticUnlock = true;
    showSplash(true);
    void resumeVault();
  } else {
    showSplash(false);
  }
}

function activity() {
  if (!session) return;
  const now = Date.now();
  if (lastActivity && now - lastActivity >= idleMs()) {
    lock('vault.idle');
    lastActivity = 0;
    return;
  }
  lastActivity = now;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(checkIdle, idleMs());
}

function checkIdle() {
  if (session && Date.now() - lastActivity >= idleMs()) {
    lock('vault.idle');
    lastActivity = 0;
  }
}

let filePickerPending = false;
let filePickerTimer;
function markFilePickerPending() {
  filePickerPending = true;
  clearTimeout(filePickerTimer);
  filePickerTimer = setTimeout(() => { filePickerPending = false; }, 120_000);
}
function clearFilePickerPendingSoon(delay = 350) {
  clearTimeout(filePickerTimer);
  filePickerTimer = setTimeout(() => { filePickerPending = false; }, delay);
}
document.addEventListener('click', event => {
  if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
    markFilePickerPending();
  }
}, true);
document.addEventListener('change', event => {
  if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
    clearFilePickerPendingSoon(150);
  }
}, true);
document.addEventListener('cancel', event => {
  if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
    clearFilePickerPendingSoon(50);
  }
}, true);
window.addEventListener('focus', () => {
  if (filePickerPending) clearFilePickerPendingSoon(1000);
});

for (const event of ['pointerdown', 'keydown', 'input', 'touchstart']) document.addEventListener(event, activity, { passive: true });
const root = document.documentElement;
bindPressEffect();
const keyboardNavigationKeys = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
function usePointerFocus() {
  root.classList.remove('keyboard-navigation');
}
document.addEventListener('pointerdown', usePointerFocus, { capture: true, passive: true });
document.addEventListener('touchstart', usePointerFocus, { capture: true, passive: true });
document.addEventListener('click', event => {
  if (event.detail > 0) usePointerFocus();
}, { capture: true });
document.addEventListener('keydown', event => {
  if (!event.altKey && !event.ctrlKey && !event.metaKey && keyboardNavigationKeys.has(event.key)) {
    root.classList.add('keyboard-navigation');
  }
}, { capture: true });

function clearNonKeyboardButtonFocus() {
  if (!root.classList.contains('keyboard-navigation') && document.activeElement instanceof HTMLButtonElement) {
    document.activeElement.blur();
  }
}
window.addEventListener('blur', clearNonKeyboardButtonFocus);
window.addEventListener('focus', clearNonKeyboardButtonFocus);
const locksOnLeaving = () => Boolean(session) && preference('lockOnHide') === 'true' &&
  !(passkeyRequest || totpRequest || filePickerPending || googleWindowOpen());
/** "Lock when leaving the app". A window that the app itself opened does not count. Tells whether it locked. */
function lockOnLeaving() {
  if (!locksOnLeaving()) return false;
  lock('vault.locked');
  return true;
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hideRecordCode?.(true);
  }
  // The Windows app does not hear about it here. Its window tells when the user has left: `hirz-left`.
  if (!document.hidden || desktop || !lockOnLeaving()) {
    checkIdle();
    if (!document.hidden) {
      void takeSavedOutside().catch(() => message('error.generic'));
      clearNonKeyboardButtonFocus();
      if (filePickerPending) clearFilePickerPendingSoon(1000);
      if (navigator.onLine && authUser) {
        const account = authUser;
        if (mayUnlock()) void resumeVault(); // The server is asked again meanwhile.
        void checkAccess(account)
          .then(current => { if (current !== false) return resumeVault(); })
          .catch(() => { if (account === authUser) showSplash(false); });
      } else if (mayUnlock()) void resumeVault();
      else showSplash(false);
    }
  }
});
window.addEventListener('pagehide', () => { if (session) lock('vault.locked'); });
el('profile-lock').onclick = () => lock('vault.locked');
el('profile-field').onclick = () => el('vault-picker').showModal();

/** Opens the unlock screen of a vault that is here. An empty id stands for the vault of the first Windows version. */
function selectVault(id) {
  stopPasskeyRequest(); // It was for the vault before.
  vaultBefore = id;
  if (choosing) navigation.visit({ ...currentPage(), choosing: false });
  else if (creatingAnother && navigation.previous() && choosing) navigation.visit({ ...currentPage(), choosing: false });
  choosing = false;
  leaveCreating();
  const chosen = profiles.find(item => item.id === selectedId);
  if (!session && shouldAutoQuickUnlock({
    hidden: document.hidden,
    automaticUnlock: true,
    passkeyRequest,
    desktop,
    windowsSessionLocked,
    session,
    usable: canQuickUnlock(chosen),
    buttonHidden: el('passkey-unlock').hidden,
  })) {
    void runAutoQuickUnlock();
  }
}
// Each of these choices belongs to the unlock screen, so it goes back there first.
el('lock-options').addEventListener('click', event => {
  if (event.target.closest('button')) navigation.back();
}, { capture: true });
el('lock-cloud').onclick = () => el('cloud').click();
el('lock-forget').onclick = () => {
  const item = profiles.find(value => value.id === selectedId);
  if (item) openForgetVault(item);
};
el('create-back').onclick = () => { if (!navigation.back()) leaveCreating(); };

/** From the page for another vault back to the vault that was chosen before, or to the first one here. */
function leaveCreating() {
  creatingAnother = false;
  legacySkipped = !legacyPending || vaultBefore !== '' && profiles.length > 0;
  const before = profiles.find(item => item.id === vaultBefore) ?? profiles[0];
  selectedId = legacySkipped && before ? before.id : '';
  el('unlock-form').reset();
  renderLocked();
}

el('storage-retry').onclick = () => location.reload();
el('new-vault').onclick = el('unlock-new').onclick = el('choose-new').onclick = openNewVault;
for (const id of ['download-vault', 'choose-download']) el(id).onclick = event => void downloadVault(event.currentTarget, null);

function openNewVault() {
  stopPasskeyRequest();
  vaultBefore = selectedId;
  navigation.visit({ ...currentPage(), creating: true, choosing: false });
  choosing = false;
  creatingAnother = true;
  legacySkipped = true;
  selectedId = '';
  el('unlock-form').reset();
  renderLocked();
  el('master').focus();
}

el('unlock-form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    const owner = unlockOwner();
    const ticket = generation;
    const master = el('master');
    const confirmation = el('master-confirm');
    const migrating = offersLegacy();
    const creating = !selectedId && !migrating;
    const name = creating ? el('vault-name').value.trim() : '';
    if (creating && master.value !== confirmation.value) {
      confirmation.value = '';
      throw new VaultUiError('error.masterMismatch');
    }
    const password = encoder.encode(master.value);
    master.value = confirmation.value = '';
    const worker = new CryptoSession();
    let item = profiles.find(value => value.id === selectedId);
    passwordUnlock = true;
    try {
      if (migrating) {
        const nativePassword = Array.from(password);
        let json;
        try {
          json = await attemptUnlock('legacy-windows', 'master',
            () => invoke('legacy_backup', { password: nativePassword }));
        } catch (error) {
          if (error instanceof VaultUiError) throw error;
          throw new VaultUiError(error === 'error.storageCanceled' ? error : 'error.legacyUnlock');
        } finally {
          nativePassword.fill(0);
        }
        if (ticket !== generation) throw new VaultUiError('error.locked');
        const { header, records } = await worker.call('restore', password, json);
        if (ticket !== generation) throw new VaultUiError('error.locked');
        const vaultStore = await ensureStore();
        if (ticket !== generation) throw new VaultUiError('error.locked');
        item = { id: crypto.randomUUID(), header, created: Date.now(), owner, legacyWindows: true };
        await vaultStore.install(item, records);
        legacyPending = false;
        await reloadProfiles();
        message('vault.legacyImported');
      } else if (creating) {
        const header = await worker.call('create', password);
        const nameEnvelope = name ? await worker.call('sealName', header.vaultId, 1, name) : undefined;
        const vaultStore = await ensureStore();
        item = { id: crypto.randomUUID(), header, created: Date.now(), owner, name, nameEnvelope, settings: {} };
        await vaultStore.install(item);
        await reloadProfiles();
      } else {
        if (!item) throw new VaultUiError('error.missingLocal');
        item = await freshUnlockProfile(item.id);
        if (item.rotation) item = await completeRotation(item, user);
        await attemptUnlock(item.header.vaultId, 'master', () => worker.call('unlock', password, item.header));
        item = await prepareOpenedVault(worker, item, owner, ticket);
      }
    } catch (error) {
      if (password.byteLength) password.fill(0);
      void worker.close();
      throw error;
    } finally {
      passwordUnlock = false;
    }
    if (ticket !== generation || !isStillOwner(owner) || desktop && windowsSessionLocked) {
      void worker.close();
      return;
    }
    lastActivity = 0;
    activate(worker, item);
    await showItems();
    void runSync();
  }, el('unlock-submit'));
};

bindEyes();

const masterDialog = el('master-prompt');
const masterForm = el('master-prompt-form');
let answerMaster;
let vaultToName = ''; // The name that has to be typed as well, before a vault is deleted.
// Spaces and direction marks that nobody sees do not count.
const plainName = name => name.normalize().replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
const sameName = (a, b) => plainName(a) === plainName(b);
const checkVaultName = () => {
  masterForm.querySelector('[type=submit]').disabled = Boolean(vaultToName) && !sameName(masterForm.elements.vault.value, vaultToName);
};
masterForm.elements.vault.oninput = checkVaultName;
/**
 * Asks for the master password of the open vault. Gives its checked bytes, which the caller must clear,
 * or nothing when the user cancels or the vault locks. `reason` says why the device could not answer instead.
 * With `vault`, the user has to type this name of the vault too. A vault without a name has none to type.
 */
function askMaster(reason, vault = '') {
  if (!session || masterDialog.open) return Promise.resolve();
  masterForm.reset();
  hidePasswords(masterForm);
  masterForm.querySelector('.form-message').textContent = reason ? t(reason) : '';
  vaultToName = vault;
  el('master-prompt-vault').hidden = !vault;
  el('master-prompt-help').textContent = vault ? t('vault.deleteHelp', { name: `\u2068${vault}\u2069` }) : t('master.help');
  checkVaultName();
  masterDialog.showModal();
  masterForm.elements.password.focus();
  return new Promise(resolve => { answerMaster = resolve; });
}
masterForm.onsubmit = event => {
  event.preventDefault();
  void action(masterForm, async () => {
    const worker = session;
    const answer = answerMaster;
    if (!worker || !answer || vaultToName && !sameName(masterForm.elements.vault.value, vaultToName)) return;
    const password = encoder.encode(masterForm.elements.password.value);
    masterForm.elements.password.value = '';
    let checked = false;
    try {
      await worker.call('verifyPassword', password.slice(), profile.header);
      checked = session === worker && masterDialog.open && answerMaster === answer;
    } finally {
      if (!checked) password.fill(0);
    }
    if (!checked) return;
    answerMaster = undefined;
    masterDialog.close();
    answer(password);
  }, event.submitter).finally(checkVaultName);
};
masterDialog.addEventListener('close', () => {
  if (masterDialog.open) return;
  masterForm.elements.vault.value = '';
  answerMaster?.();
  answerMaster = undefined;
});

/**
 * Asks who is there before one action of the open vault: with the device when quick unlock is on, otherwise with
 * the master password. The device has to give the key that opens this vault, so a plain yes is not enough.
 * Gives true only for a pass, which nothing keeps. An action that needs the password itself uses `askMaster`.
 */
async function confirmOwner() {
  const worker = session;
  if (!worker || passkeyRequest || masterDialog.open) return false;
  let reason;
  // Through its Windows app the extension opens the vault without giving the key, so there the password stays.
  if (canQuickUnlock(profile) && profile.passkey.provider !== 'native') {
    const controller = new AbortController();
    passkeyRequest = controller;
    let secret;
    try {
      const item = (await store.profiles()).find(value => value.id === profile?.id);
      if (session !== worker || controller.signal.aborted) return false;
      if (!sameUnlockState(profile, item)) throw new VaultUiError('passkey.failed');
      secret = await untilStopped(controller.signal,
        readVaultPasskey(item.passkey, controller.signal, item.id, t('unlock.useMaster')), late => late.fill(0));
      if (session !== worker || controller.signal.aborted) return false;
      await worker.call('verifyPasskey', secret, item.header, item.passkey.envelope);
      return session === worker && !controller.signal.aborted;
    } catch (error) {
      if (session !== worker || controller.signal.aborted) return false;
      if (error?.code !== 'password') {
        reason = quickUnlockError(error, { desktop, android });
        // Closed by the person: nothing happens. Windows Hello has no button for the other way, so there the box follows.
        if (!reason && !desktop) return false;
      }
    } finally {
      if (secret?.byteLength) secret.fill(0);
      if (passkeyRequest === controller) passkeyRequest = undefined;
    }
  }
  const password = await askMaster(reason);
  password?.fill(0);
  return Boolean(password) && session === worker;
}

const securityDialog = el('security-settings');
const twoStep = createTwoStep({
  el, t, action, message, errorKey, openSignIn,
  getConnection: () => connection,
  getSession: () => session,
  copy: key => copySecret(session, Promise.resolve(key), 'item.copied'),
  // Google's sign-in window cannot open inside the web app page, only on the sign-in page.
  withGoogle: desktop ? withGoogleWindow : android ? use => use() : null,
  googleAgain: desktop,
});

function renderSecurity() {
  const supported = supportsPasskeys();
  const registration = profile?.passkey;
  const enabled = isVaultPasskeyUsable(registration);
  const enableKey = desktop ? 'passkey.enableWindows' : android ? 'passkey.enableAndroid' : 'passkey.enable';
  const status = !enabled && (registration && desktop ? 'passkey.windowsRenew' :
    registration && android ? 'passkey.androidRenew' : !supported && 'passkey.unsupported');
  el('biometric-switch').closest('label').title = status ? t(status) : '';
  const switchLabel = el('biometric-switch-label');
  if (switchLabel) {
    switchLabel.dataset.i18n = enableKey;
    switchLabel.textContent = t(enableKey);
  }
  el('biometric-switch').checked = enabled;
  el('totp-verification').checked = requireTotpVerification();
  el('biometric-switch').disabled = !supported && !registration;
  el('passkey-remove').hidden = !registration || enabled;
  renderTips();
  twoStep.render();
}

settingChanges?.addEventListener('message', ({ data }) => {
  useVaultSettings(data.id, data.settings);
  if (profile?.id !== data.id) return;
  renderVaultSettings();
  if (securityDialog.open) renderSecurity();
  void applyScreenshotPreference().catch(() => {});
  activity();
  renderRows();
});

el('totp-verification').onchange = event => {
  if (!session) return;
  totpRequest?.abort();
  hideRecordCode?.();
  savePreference('totpVerification', event.target.checked);
};

el('biometric-switch').onchange = () => {
  if (isVaultPasskeyUsable(profile?.passkey)) {
    el('passkey-remove').click();
  } else {
    el('biometric-switch').checked = false; // Until the vault has it.
    void enrollQuickUnlock();
  }
};
el('profile-settings').onclick = () => {
  if (!session) return;
  hideRecordCode?.();
  renderSecurity();
  renderBackupSettings();
  securityDialog.showModal();
  void twoStep.refresh();
};

securityDialog.addEventListener('close', () => {
  stopPasskeyRequest();
});

const enrollQuickUnlock = () => action(null, async () => {
  const worker = session;
  if (!worker || passkeyRequest) return;
  const password = await askMaster();
  if (!password) return;
  const current = profile;
  if (session !== worker || !current || passkeyRequest || !securityDialog.open) return void password.fill(0);
  const controller = new AbortController();
  passkeyRequest = controller;
  let secret, registration, registered = false;
  try {
    const result = await untilStopped(controller.signal, createVaultPasskey(current.id, controller.signal), late => {
      late.secret.fill(0);
      void removeVaultPasskey(late.registration, current.id).catch(() => {});
    }).catch(error => {
      if (controller.signal.aborted) throw new VaultUiError('error.locked'); // Closing the settings needs no message.
      throw error instanceof VaultUiError ? error : new VaultUiError('passkey.failed');
    });
    secret = result.secret;
    registration = result.registration;
    if (controller.signal.aborted || session !== worker) return;
    const envelope = await worker.call('wrapPasskey', secret, password, current.header);
    if (controller.signal.aborted || session !== worker) return;
    const next = await store.updateProfile(current.id, stored => {
      if (!sameHeader(current.header, stored.header) || stored.rotation || isVaultPasskeyUsable(stored.passkey)) {
        throw new VaultUiError('passkey.failed');
      }
      return { passkey: { ...registration, envelope } };
    });
    registered = true;
    if ((android || desktop) && current.passkey) await removeVaultPasskey(current.passkey, current.id).catch(() => {});
    if (session === worker) {
      profile = next;
      profiles = profiles.map(item => item.id === next.id ? next : item);
      renderSecurity();
    }
  } finally {
    if (secret?.byteLength) secret.fill(0);
    if (password.byteLength) password.fill(0);
    if (!registered && registration) await removeVaultPasskey(registration, current.id).catch(() => {});
    if (passkeyRequest === controller) passkeyRequest = undefined;
  }
});

el('passkey-remove').onclick = () => void action(null, async () => {
  const worker = session;
  if (!worker || !profile) return;
  const item = profile;
  await removeVaultPasskey(item.passkey, item.id);
  const next = await store.updateProfile(item.id, () => ({ passkey: undefined }));
  if (session === worker) {
    profile = next;
    profiles = profiles.map(item => item.id === next.id ? next : item);
    renderSecurity();
  }
}, el('passkey-remove'));

/** Ends the open request at once, also when a browser extension keeps it and ignores that it was stopped. */
function stopPasskeyRequest() {
  passkeyRequest?.abort();
  passkeyRequest = undefined;
  namePasskeyButton();
}

/** One button asks for the fingerprint, and gives up while the request is open. */
function namePasskeyButton() {
  const label = el('passkey-unlock').querySelector('[data-i18n]');
  label.dataset.i18n = passkeyRequest ? 'unlock.cancelFingerprint' : 'unlock.fingerprint';
  label.textContent = t(label.dataset.i18n);
}

const unlockWithDevice = ({ automatic = false } = {}) => action(null, async () => {
  if (automatic && desktop && windowsSessionLocked) return;
  if (passkeyRequest || automatic && !mayUnlock()) return;
  const owner = unlockOwner();
  const ticket = generation;
  const selected = profiles.find(value => value.id === selectedId);
  if (!selected?.passkey) return;
  const controller = new AbortController();
  passkeyRequest = controller;
  const stopped = () => controller.signal.aborted || ticket !== generation || selected.id !== selectedId || Boolean(session)
    || desktop && windowsSessionLocked || !isStillOwner(owner);
  const worker = new CryptoSession();
  let secret;
  try {
    const item = (await store.profiles()).find(value => value.id === selected.id);
    if (stopped() || !isVaultPasskeyUsable(item?.passkey) || !isVaultOwnedBy(item, owner)) return;
    // A change of the vault on another device arrives while the prompt is open, or locks the open vault again.
    if (user) void reconcileVaultHeaders(user).catch(() => {});
    // Something else can hold the request for long, so the master password is there meanwhile.
    renderLocked();
    showSplash(false);
    secret = await untilStopped(controller.signal, readVaultPasskey(item.passkey, controller.signal, item.id),
      late => late.fill(0));
    if (stopped()) return;
    await worker.call('unlockPasskey', secret, item.header, item.passkey.envelope);
    if (stopped()) return;
    const named = await readLocalName(worker, item);
    const fresh = (await store.profiles()).find(value => value.id === item.id);
    if (stopped()) return;
    if (!sameUnlockState(item, fresh) || !isVaultOwnedBy(fresh, owner)) {
      if (user) await reloadProfiles();
      throw new VaultUiError('vault.credentialsChanged');
    }
    lastActivity = 0;
    // The vault opens on this device first. The server is asked at the same time, and a refusal locks it again.
    passkeyRequest = undefined;
    activate(worker, { ...fresh, name: named.name });
    await showItems();
    void runSync();
  } catch (error) {
    const key = quickUnlockError(error, { automatic, desktop, android });
    if (key && !controller.signal.aborted) throw new VaultUiError(key);
  } finally {
    if (secret?.byteLength) secret.fill(0);
    if (session !== worker) void worker.close();
    if (passkeyRequest === controller) passkeyRequest = undefined;
    if (!session && !passkeyRequest && !controller.signal.aborted) renderLocked();
  }
});
el('passkey-unlock').onclick = event => {
  if (!passkeyRequest) return void unlockWithDevice();
  if (event.detail > 1) return; // The second press of a double click.
  stopPasskeyRequest();
};

function requireCloudAccount(item, account) {
  const identity = item.cloud ?? item.linking;
  if (!account || !navigator.onLine || connection.identity(account) !== identity) {
    throw new VaultUiError('error.syncOffline');
  }
}

async function completeRotation(item, account) {
  requireCloudAccount(item, account);
  try {
    await connection.rotateHeader(vaultPlace(account.uid, item), item.header, item.rotation);
  } catch (error) {
    if (error.key === 'error.cloudMismatch' || error.key === 'error.vaultDeleting') {
      const reset = await store.updateProfile(item.id, current =>
        sameHeader(current.rotation, item.rotation) ? { rotation: undefined } : {});
      profiles = profiles.map(value => value.id === reset.id ? reset : value);
    }
    throw error;
  }
  const updated = await store.updateProfile(item.id, current => {
    if (sameHeader(current.header, item.rotation)) return {};
    if (!sameHeader(current.header, item.header) || !sameHeader(current.rotation, item.rotation)) {
      throw new VaultUiError('error.cloudMismatch');
    }
    return completedRotationPatch(item.rotation);
  });
  void removeVaultPasskey(item.passkey, item.id).catch(() => {});
  credentialChanges?.postMessage(item.id);
  profiles = profiles.map(value => value.id === updated.id ? updated : value);
  return updated;
}

const renameDialog = el('rename-vault-dialog');
const renameForm = renameDialog.querySelector('form');

el('rename-vault').onclick = () => {
  if (!profile || !session) return;
  renameForm.elements.name.value = profile.name ?? '';
  renameDialog.showModal();
};

renameForm.onsubmit = event => {
  event.preventDefault();
  void action(renameForm, async () => {
    const worker = session;
    const item = profile;
    const name = renameForm.elements.name.value.trim();
    if (!worker || !item || !name) return;
    const nameEnvelope = await worker.call('sealName', item.header.vaultId, 1, name);
    if (session !== worker) return;
    const updated = await store.updateProfile(item.id, () => ({ name, nameEnvelope, nameEdit: crypto.randomUUID() }));
    if (session !== worker) return;
    profile = updated;
    profiles = profiles.map(value => value.id === item.id ? updated : value);
    showVaultName(name);
    renameDialog.close();
    void runSync();
  }, event.submitter);
};

const changeDialog = el('change-master-dialog');
const deleteDialog = el('delete-vault-dialog');
const forgetDialog = el('forget-vault-dialog');
const changeForm = changeDialog.querySelector('form');
const deleteForm = deleteDialog.querySelector('form');
const forgetForm = forgetDialog.querySelector('form');

function openForgetVault(item) {
  if (session) return;
  forgetForm.dataset.profile = item.id;
  const old = isOwnerless(item);
  for (const target of forgetForm.querySelectorAll('[data-forget]')) {
    target.dataset.i18n = old ? { action: 'vault.deleteOld', notice: 'vault.deleteOldNotice' }[target.dataset.forget]
      : { action: 'vault.forget', notice: 'vault.forgetNotice' }[target.dataset.forget];
    target.textContent = t(target.dataset.i18n);
  }
  el('forget-vault-name').textContent = profileLabel(item);
  forgetForm.querySelector('.form-message').textContent = '';
  forgetDialog.showModal();
}

/** Deletes one vault and its quick unlock from this device. The cloud copy stays. */
async function removeLocalVault(item) {
  await removeVaultPasskey(item.passkey, item.id);
  await store.removeProfile(item.id, item.header);
  removeLocalVaultActivity(item.id);
  await removePreview(item.id).catch(() => {});
  if (android) await devicePlugin.invalidateFillSnapshot({ profile: item.id, forget: true }).catch(() => {});
}

/** Gives up the owner of a vault whose account is gone, so that any account can still reach it. */
const releaseVault = item => store.updateProfile(item.id, current => ({
  owner: undefined, cloud: undefined, linking: undefined, further: undefined,
  cloudSince: undefined, again: undefined, released: Boolean(current.cloud) || current.released,
}));

forgetForm.onsubmit = event => {
  event.preventDefault();
  void action(forgetForm, async () => {
    requireAccess();
    const item = profiles.find(value => value.id === forgetForm.dataset.profile);
    if (!item || session) return;
    if (selectedId === item.id) {
      ++generation;
      stopPasskeyRequest();
    }
    await removeLocalVault(item);
    forgetDialog.close();
    await reloadProfiles(selectedId === item.id);
    message(isOwnerless(item) ? 'vault.oldDeleted' : 'vault.forgotten');
  }, event.submitter);
};

el('change-master').onclick = () => {
  if (!session) return;
  hidePasswords(changeForm);
  changeDialog.showModal();
};

function openDeleteVault() {
  if (!session) return;
  const linked = Boolean(profile.cloud || profile.linking);
  for (const option of deleteForm.elements.scope.options) option.disabled = option.value !== 'local' && !linked;
  deleteDialog.showModal();
}

changeForm.onsubmit = event => {
  event.preventDefault();
  void action(changeForm, async () => {
    const worker = session;
    const account = user;
    if (!worker || maintenance) return;
    if (changeForm.elements.next.value !== changeForm.elements.confirm.value) {
      throw new VaultUiError('error.masterMismatch');
    }
    const requireLink = item => {
      if (item.cloud || item.linking) requireCloudAccount(item, account);
      if (item.linking && !item.cloud) throw new VaultUiError('error.cloudMismatch');
    };
    requireLink(profile);
    const currentPassword = await askMaster();
    if (!currentPassword) return;
    const item = profile;
    try {
      if (session !== worker || maintenance || !changeDialog.open) throw new VaultUiError('error.locked');
      requireLink(item);
    } catch (error) {
      currentPassword.fill(0);
      throw error;
    }
    const nextPassword = encoder.encode(changeForm.elements.next.value);
    changeForm.reset();
    maintenance = worker;
    try {
      const header = await worker.call('changeMasterPassword', currentPassword, nextPassword, item.header);
      if (session !== worker) return;
      const next = await store.updateProfile(item.id, current => {
        if (!sameHeader(current.header, item.header) || current.rotation || current.linking ||
          current.cloud !== item.cloud) throw new VaultUiError('error.cloudMismatch');
        return item.cloud ? { rotation: header } : { header, passkey: undefined };
      });
      if (next.rotation) {
        try {
          await completeRotation(next, account);
        } catch (error) {
          if (session === worker) lock(errorKey(error, 'error.rotationPending'));
          throw error;
        }
      }
      if (!next.rotation) {
        void removeVaultPasskey(item.passkey, item.id).catch(() => {});
        credentialChanges?.postMessage(item.id);
      }
      if (session !== worker) return;
      await reloadProfiles();
      lock('vault.masterChanged');
    } finally {
      if (currentPassword.byteLength) currentPassword.fill(0);
      if (nextPassword.byteLength) nextPassword.fill(0);
      if (maintenance === worker) maintenance = undefined;
      if (session === worker) void runSync(); // It did not work, and a sync may have stopped for it.
    }
  }, event.submitter);
};

deleteForm.onsubmit = event => {
  event.preventDefault();
  void action(deleteForm, async () => {
    const worker = session;
    const account = user;
    if (!worker || maintenance || !deleteForm.elements.confirm.checked) return;
    const scope = deleteForm.elements.scope.value;
    if (scope !== 'local') requireCloudAccount(profile, account);
    const secret = await askMaster(undefined, plainName(profile.name ?? '') && profile.name);
    if (!secret) return;
    secret.fill(0); // Already checked, and nothing else needs it.
    const item = profile;
    if (session !== worker || maintenance || !deleteDialog.open) return;
    if (scope !== 'local') requireCloudAccount(item, account);
    maintenance = worker;
    try {
      const snapshot = scope === 'cloud' ? await store.list(item.id) : [];
      const retained = scope === 'cloud' ? await worker.call('reseed', snapshot) : [];
      if (session !== worker) return;
      if (scope !== 'local') {
        try {
          await connection.removeVault(vaultPlace(account.uid, item), item.header, scope === 'both');
        } catch (error) {
          if (error instanceof VaultUiError) throw error;
          throw new VaultUiError(error.code === 'permission-denied' || error.code === 'unauthenticated'
            ? 'error.cloudDeleteAccess' : 'error.cloudDeleteRetry');
        }
      }
      if (scope === 'cloud') await store.detachProfile(item.id, item.header, snapshot, retained);
      else {
        await removeVaultPasskey(item.passkey, item.id);
        await store.removeProfile(item.id, item.header);
        removeLocalVaultActivity(item.id);
        await removePreview(item.id).catch(() => {});
        if (android) await devicePlugin.invalidateFillSnapshot({ profile: item.id, forget: true }).catch(() => {});
      }
      if (session !== worker) return;
      await reloadProfiles(true);
      lock(scope === 'cloud' ? 'vault.cloudDeleted' : 'vault.deleted');
    } finally {
      if (maintenance === worker) maintenance = undefined;
      if (session === worker) void runSync(); // It did not work, and a sync may have stopped for it.
    }
  }, event.submitter);
};

const backupIsOn = item => Boolean(item?.deviceBackup && !item.deviceBackup.off);

function renderBackupSettings() {
  el('device-backup-choose').disabled = !supportsDeviceBackup();
  const input = el('device-backup-switch');
  input.disabled = !supportsDeviceBackup();
  input.checked = backupIsOn(profile);
}

function renderBackupReminder() {
  const banner = el('backup-reminder');
  if (!session || !profile || recordViewRow || tab !== 'home') {
    banner.hidden = true;
    return;
  }
  const activeCount = rows.filter(row => row.info && !row.info.trashed && !['folder', 'avatar'].includes(row.info.type)).length;
  const health = getBackupHealthState(profile, activeCount, Date.now());
  banner.hidden = !health.showBanner;
  if (!health.showBanner) return;
  el('backup-reminder-text').textContent = health.status === 'never'
    ? t('backup.reminderNever')
    : t('backup.reminderOverdue', { count: number(health.daysSinceBackup) });
}

function setDeviceBackup(backup) {
  profile = { ...profile, deviceBackup: backup, ...(backup?.savedAt ? { lastBackupAt: Math.max(profile?.lastBackupAt ?? 0, backup.savedAt) } : {}) };
  profiles = profiles.map(item => item.id === profile.id ? { ...item, deviceBackup: backup, ...(backup?.savedAt ? { lastBackupAt: Math.max(item.lastBackupAt ?? 0, backup.savedAt) } : {}) } : item);
  renderBackupReminder();
}

function queueDeviceBackup() {
  const worker = session;
  const item = profile;
  if (!worker || !backupIsOn(item) || !supportsDeviceBackup()) return;
  if (backupTask?.worker === worker) {
    backupTask.again = true;
    return backupTask.promise;
  }
  const task = { worker, again: false };
  backupTask = task;
  const isCurrent = () => session === worker && profile?.id === item.id;
  task.promise = (async () => {
    try {
      do {
        task.again = false;
        const backup = await saveDeviceBackup(store, item, worker, isCurrent);
        if (!isCurrent() || !backup) return;
        setDeviceBackup(backup);
        backupIssue = undefined;
        renderBackupSettings();
      } while (task.again && isCurrent());
    } catch (error) {
      if (!isCurrent()) return;
      const key = errorKey(error, 'backup.deviceFailed');
      if (backupIssue !== key) message(key);
      backupIssue = key;
      renderBackupSettings();
    } finally {
      if (backupTask === task) backupTask = undefined;
    }
  })();
  return task.promise;
}

/** Saves the backup setting of the open vault. A folder that was chosen before is kept while the switch is off. */
async function saveBackupSetting(worker, item, change) {
  const next = await navigator.locks.request(backupLock(item.id), () =>
    store.updateProfile(item.id, current => ({ deviceBackup: change(current.deviceBackup) })));
  if (session !== worker) return false;
  setDeviceBackup(next.deviceBackup);
  backupIssue = undefined;
  renderBackupSettings();
  return true;
}

/** Runs a system folder window. Leaving the app for it does not lock the vault. */
async function withFolderWindow(run) {
  markFilePickerPending();
  try {
    return await run();
  } catch (error) {
    if (error.name !== 'AbortError') throw error instanceof VaultUiError ? error : new VaultUiError('backup.deviceFailed');
  } finally {
    clearFilePickerPendingSoon();
  }
}

/** Opens the folder window. Closing it without a folder changes nothing. */
async function chooseDeviceBackup(worker, item) {
  const directory = await withFolderWindow(() => chooseBackupDirectory());
  if (!directory || session !== worker) return;
  if (await saveBackupSetting(worker, item, () => ({ directory }))) await queueDeviceBackup();
}

function changeDeviceBackup(run, control) {
  const worker = session;
  const item = profile;
  if (!worker || !item) return renderBackupSettings();
  void action(null, () => run(worker, item), control).finally(renderBackupSettings);
}

el('device-backup-choose').onclick = event => changeDeviceBackup(chooseDeviceBackup, event.currentTarget);
el('device-backup-switch').onchange = event => {
  const input = event.currentTarget;
  const on = input.checked;
  renderBackupSettings(); // The switch moves only after the change is saved.
  changeDeviceBackup(async (worker, item) => {
    const saved = item.deviceBackup;
    if (!on) return void await saveBackupSetting(worker, item, backup => backup && ({ ...backup, off: true }));
    if (!saved?.directory) return chooseDeviceBackup(worker, item);
    let directory = saved.directory;
    const state = await withFolderWindow(() => requestBackupPermission(directory, value => { directory = value; }));
    if (state !== 'granted' || session !== worker) return;
    const moved = directory !== saved.directory;
    if (await saveBackupSetting(worker, item, backup => moved || !backup ? { directory } : { ...backup, off: undefined })) {
      await queueDeviceBackup();
    }
  }, input);
};

function categorySeparator() {
  return language() === 'ar' ? '\u060c ' : ', ';
}

function setFilter(value) {
  filter = value;
  renderRows();
  el('collection-options').close();
}

function removeLocalVaultActivity(profileId) {
  deleteGeneratorHistory(profileId);
  localStorage.removeItem('hirz.last-used.' + profileId);
}

function noteItemUse(id) {
  if (!profile) return;
  lastUsed[id] = Date.now();
  try {
    localStorage.setItem('hirz.last-used.' + profile.id, JSON.stringify(lastUsed));
  } catch {
    // Sorting still works for this session when browser storage is unavailable.
  }
}

/** Every list of items on a phone, on Home and in Browse: a bar at the top, and a box before each item. */
const selectsItems = () => Boolean(session) && !layout.wide() && (tab === 'home' || (tab === 'browse' && Boolean(collection)));
const selectingItems = () => selecting && selectsItems();
/** The selected items. A search hides some of them, but does not clear them. */
const pickedRows = () => (selectingItems() ? sectionRows : visibleRows).filter(row => selectedRows.has(row.id));

function renderSelectBar() {
  const on = selectingItems();
  if (session && on !== el('shell').classList.contains('selecting-layout')) el('sidebar').hidden = on;
  el('shell').classList.toggle('selecting-layout', on);
  el('select-bar').hidden = !on;
  // The bar stands in the header of the page, and Home has its own.
  const header = on && tab === 'home' ? document.querySelector('.app-bar') : el('workspace-title-bar');
  if (el('select-bar').parentElement !== header) header.append(el('select-bar'));
  navigation.modeChanged();
  if (!on) return;
  el('select-count').textContent = t('collection.selectedTitle', { count: number(selectedRows.size) });
  el('select-share').hidden = !folder && !VAULT_KINDS.includes(collection);
  el('select-share').disabled = el('select-more').disabled = !selectedRows.size;
  el('select-all').disabled = !visibleRows.length && !selectedRows.size;
  el('select-all').setAttribute('aria-label', t(allSelected() ? 'collection.deselectAll' : 'collection.selectAll'));
}
const allSelected = () => visibleRows.length > 0 && visibleRows.every(row => selectedRows.has(row.id));

function startSelecting(id) {
  selecting = true;
  selectedRows.clear();
  if (id) selectedRows.add(id);
  renderRows();
}

function stopSelecting() {
  selecting = false;
  selectedRows.clear();
  renderRows();
}

function renderCollectionSelection(shown) {
  visibleRows = shown.filter(row => !row.conflict);
  const candidates = new Set((selectingItems() ? sectionRows : visibleRows).map(row => row.id));
  for (const id of selectedRows) if (!candidates.has(id)) selectedRows.delete(id);
  if (selectingItems() && !sectionRows.length) selecting = false;
  renderSelectBar();
  el('selection-toolbar').hidden = !layout.wide() || !selectedRows.size || !visibleRows.length;
  el('selection-count').textContent = t('collection.selectedCount', { count: number(selectedRows.size) });
  const apply = el('selection-apply');
  apply.textContent = t(tab === 'browse' && collection === 'trash' ? 'item.restore' : 'item.moveTrash');
  apply.disabled = selectedRows.size === 0;
  el('selection-move').hidden = tab === 'browse' && ['trash', 'shared', 'folder'].includes(collection) && !folder;
  el('selection-move').disabled = selectedRows.size === 0;
  const all = allSelected();
  el('selection-all').textContent = t(all ? 'collection.deselectAll' : 'collection.selectAll');
  el('collection-select').disabled = visibleRows.length === 0;
  for (const box of el('records').querySelectorAll('[data-select]')) {
    box.checked = box.dataset.select ? selectedRows.has(box.dataset.select) : all;
    if (!box.dataset.select) box.indeterminate = !all && selectedRows.size > 0;
  }
}

function toggleRowSelection(id, next) {
  if (next) selectedRows.add(id);
  else selectedRows.delete(id);
  renderCollectionSelection(visibleRows);
}

const INTERNAL_VAULT_TYPES = new Set(['folder', 'file', 'sharedItem', 'emailMask', 'emergencyContact', 'attachmentChunk']);

// The answers of the open vault for this list, so that Back shows a search again at once.
const searches = new Map();
function searchResult(terms) {
  const worker = session;
  const hidden = preference('hideIdentifiers') === 'true';
  const key = JSON.stringify([hidden, terms]);
  if (!searches.has(key)) {
    const asked = {};
    searches.set(key, asked);
    void worker.call('search', terms, hidden).then(ids => {
      if (session !== worker || searches.get(key) !== asked) return;
      asked.ids = new Set(ids);
      renderRows();
    }).catch(() => { if (searches.get(key) === asked) searches.delete(key); });
  }
  return searches.get(key).ids;
}

/** The table of a laptop says in which folder an item is, except on the pages where the answer is always the same. */
const showsFolders = () => layout.wide() && !folder && (tab === 'home' || VAULT_KINDS.includes(collection));
const folderName = ({ info }) => info?.folderId && rows.find(row => row.id === info.folderId && !row.info?.trashed)?.info?.title || '';

/** Opens Settings at one of its rows. */
function openSetting(id) {
  el('profile-settings').click();
  const control = el(id);
  control.scrollIntoView({ block: 'center' });
  control.focus({ preventScroll: true });
}

/** The page of a recommendation says what the setting does, and its button leads there. */
function openTip(name, icon, setting) {
  el('vault-tip-icon').className = 'icon ' + icon;
  el('vault-tip-title').textContent = t(`tips.${name}Title`);
  el('vault-tip-text').textContent = t(`tips.${name}Text`);
  el('vault-tip-open').onclick = () => {
    el('vault-tip-page').close();
    openSetting(setting);
  };
  el('vault-tip-page').showModal();
}

/** What the owner of this vault can still do. A card stays until its cross is pressed. */
function renderTips() {
  const visible = layout.wide() && session && rowsRead && tab === 'home' && !filter && !el('search').value.trim() && el('vault-empty').hidden;
  const hidden = preference('hiddenTips').split(' ');
  const tips = visible ? [
    ['contact', 'icon-category-contact', () => void openEditor(undefined, 'contact')],
    ...(supportsPasskeys() ? [['biometric', 'icon-tabler-fingerprint', () => openTip('biometric', 'icon-tabler-fingerprint', 'biometric-switch')]] : []),
    ['autolock', 'icon-clock', () => openTip('autolock', 'icon-window-lock', 'autolock-minutes')],
  ].filter(([name]) => !hidden.includes(name)) : [];
  el('vault-tips').hidden = !tips.length;
  el('vault-tips-title').textContent = t('tips.title', { count: number(tips.length) });
  el('vault-tips-list').replaceChildren(...tips.map(([name, icon, open]) => {
    const title = t('tips.' + name);
    const card = node('div', '', 'vault-tip');
    const main = button('', open);
    const badge = node('span', '', 'vault-tip-badge');
    badge.setAttribute('aria-hidden', 'true');
    badge.append(node('span', '', 'icon ' + icon));
    main.append(badge, node('span', title));
    const hide = button('', () => {
      void savePreference('hiddenTips', [...hidden.filter(Boolean), name].join(' '));
      renderTips();
      (el('vault-tips-list').querySelector('.vault-tip-hide') ?? el('add')).focus({ preventScroll: true });
    }, 'vault-tip-hide');
    hide.setAttribute('aria-label', t('tips.hide', { title }));
    hide.append(node('span', '', 'icon icon-tabler-x'));
    card.append(main, hide);
    return card;
  }));
  requestAnimationFrame(moveTips); // Measuring now would lay out a long list one more time.
}

/** The arrows show only while a card has no room, and one rests at the end of its way. */
function moveTips() {
  const list = el('vault-tips-list');
  const room = list.scrollWidth - list.clientWidth;
  const at = Math.abs(list.scrollLeft);
  for (const id of ['vault-tips-previous', 'vault-tips-next']) el(id).hidden = room < 2;
  el('vault-tips-previous').disabled = at < 2;
  el('vault-tips-next').disabled = at > room - 2;
}
for (const [id, way] of [['vault-tips-previous', -1], ['vault-tips-next', 1]]) {
  el(id).onclick = () => {
    const list = el('vault-tips-list');
    const step = (list.firstElementChild?.offsetWidth ?? 0) + 10;
    list.scrollBy({ left: way * step * (document.documentElement.dir === 'rtl' ? -1 : 1), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
}
el('vault-tips-list').addEventListener('scroll', moveTips, { passive: true });
new ResizeObserver(moveTips).observe(el('vault-tips-list'));

/** The first row of a list on a wide window: select everything, and the ways to sort. */
function listHead(shown) {
  const head = node('div', '', 'list-head');
  const box = node('input');
  box.type = 'checkbox';
  box.dataset.select = '';
  box.setAttribute('aria-label', t('collection.selectAll'));
  box.onchange = () => el('selection-all').click();
  const { mode, direction } = collectionSort();
  const columns = [['title', 'list.title', 'collection.sortTitle'], ['used', 'list.used', 'collection.sortUsed'],
    ...(showsFolders() ? [['folder', 'list.folder', 'list.sortFolder']] : [])];
  head.append(box, ...columns.map(([kind, label, help]) => {
    const control = button(t(label), () => {
      sortCollection(kind);
      el('records').querySelector(`[data-sort="${kind}"]`)?.focus({ preventScroll: true });
    }, 'list-sort');
    control.dataset.sort = kind;
    control.disabled = kind === 'folder' && !shown.some(row => folderName(row));
    control.title = t(help);
    control.setAttribute('aria-pressed', String(mode === kind));
    if (mode === kind) control.dataset.direction = direction === (kind === 'used' ? -1 : 1) ? 'up' : 'down';
    return control;
  }));
  return head;
}

function renderRows() {
  if (!session) return;
  if (tab !== 'home' && (tab !== 'browse' || !collection)) return;
  if (!rowsRead) {
    el('shell').classList.remove('vault-empty-layout', 'section-empty-layout');
    el('vault-empty').hidden = true;
    el('list-heading').textContent = '';
    el('records').replaceChildren();
    return renderTips();
  }
  const terms = el('search').value.trim().split(/\s+/u).filter(Boolean);
  // The search in the header of a laptop looks through everything, also shared items, folders and Trash.
  const everywhere = layout.wide() && tab === 'home' && terms.length > 0;
  const view = rows.filter(({ info }) => {
    if (!info || info.type === 'attachmentChunk' || info.type === 'emailMask' || info.type === 'emergencyContact') return false;
    if (everywhere) return !INTERNAL_VAULT_TYPES.has(info.type) || ['folder', 'sharedItem'].includes(info.type);
    if (tab === 'home') return !info.trashed && !INTERNAL_VAULT_TYPES.has(info.type);
    if (collection === 'trash') return info.trashed === true;
    if (collection === 'passkey') return info.type === 'password' && info.hasSiteKey && !info.trashed;
    if (collection === 'shared') return info.type === 'sharedItem' && !info.trashed;
    if (info.trashed) return false;
    if (folder) return info.folderId === folder;
    return (info.type ?? 'password') === collection && !(collection === 'password' && info.passkeyOnly);
  });
  const categories = [...new Set(view.flatMap(row => row.info?.categories ?? []))].sort((a, b) => a.localeCompare(b, language()));
  if (filter && !categories.includes(filter)) filter = '';
  el('category-all').setAttribute('aria-pressed', String(!filter));
  el('nav').hidden = categories.length === 0;
  el('nav').open = Boolean(filter);
  const categoryButtons = [];
  for (const tag of categories) {
    const item = button('', () => setFilter(tag));
    item.setAttribute('aria-pressed', String(filter === tag));
    item.append(node('bdi', tag));
    categoryButtons.push(item);
  }
  el('categories').replaceChildren(...categoryButtons);
  const found = terms.length ? searchResult(terms) : undefined;
  if (terms.length && !found) return; // It comes back here with the answer.
  const { mode, direction } = collectionSort();
  const byTitle = (a, b) => a.place - b.place;
  const byFolder = (a, b) => {
    const [one, other] = [folderName(a), folderName(b)];
    return one && other ? direction * one.localeCompare(other, language()) : Number(!one) - Number(!other); // Those without a folder stay last.
  };
  const shown = [...view].sort((a, b) => mode === 'title' ? direction * byTitle(a, b)
    : mode === 'folder' ? byFolder(a, b) || byTitle(a, b) : direction * ((lastUsed[b.id] ?? 0) - (lastUsed[a.id] ?? 0)) || byTitle(a, b)).filter(({ id, info }) => {
    if (tab === 'browse' && collection === 'shared' && sharedFilter !== 'all' && info?.direction !== sharedFilter) return false;
    if (filter && !info?.categories.includes(filter)) return false;
    return !found || found.has(id);
  });
  el('home-quick-label').hidden = tab !== 'home' || Boolean(terms.length || filter);
  sectionRows = view.filter(row => !row.conflict);
  renderCollectionSelection(shown);
  el('trash-empty-group').hidden = !(tab === 'browse' && collection === 'trash');
  el('trash-empty-btn').disabled = !view.some(row => !row.conflict);
  if (notificationsOpen) renderNotifications();
  el('shared-filters').hidden = !(tab === 'browse' && collection === 'shared' && view.length);
  for (const btn of el('shared-filters').querySelectorAll('[data-shared-filter]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.sharedFilter === sharedFilter));
  }
  const remindersBanner = el('documents-reminders');
  if (tab === 'browse' && collection === 'document' && !folder) {
    const due = findDueDocumentReminders(view.map(r => ({ ...r.info, id: r.id })), Date.now());
    if (due.length) {
      const heading = node('strong', t('document.remindersHeading'));
      const list = due.slice(0, 4).map(({ item: docInfo, reminder }) => {
        const rowMatch = view.find(r => r.id === docInfo.id);
        const line = node('div', '', 'document-reminder-row');
        const badgeText = reminder.status === 'expired'
          ? t('document.expiredBadge')
          : reminder.status === 'reminder_due' ? t('document.reminderDue')
            : t('document.dueSoonBadge', { count: number(reminder.daysRemaining) });
        line.append(
          node('span', `${docInfo.title} · ${badgeText}`),
          rowMatch ? button(t('action.show'), () => void openRecordView(rowMatch), 'plain') : null,
        );
        return line;
      });
      remindersBanner.replaceChildren(heading, ...list.filter(Boolean));
      remindersBanner.hidden = false;
    } else {
      remindersBanner.replaceChildren();
      remindersBanner.hidden = true;
    }
  } else {
    remindersBanner.replaceChildren();
    remindersBanner.hidden = true;
  }
  el('list-heading').textContent = folder
    ? rows.find(row => row.id === folder)?.info?.title ?? t('browse.folders')
    : accountCount(shown.length);
  const folderCounts = new Map();
  for (const { info } of rows) {
    if (info?.folderId && !info.trashed) {
      folderCounts.set(info.folderId, (folderCounts.get(info.folderId) ?? 0) + 1);
    }
  }
  // Each empty section has its own page, with what to do first. The header then has only Back.
  const emptySection = tab === 'browse' && !folder && !view.length ? collection : '';
  el('section-options').hidden = tab !== 'browse' || Boolean(emptySection);
  el('add').hidden = tab === 'browse' && (Boolean(emptySection) || ['shared', 'trash', ...(layout.wide() ? [] : ['passkey'])].includes(collection));
  el('shell').classList.toggle('section-empty-layout', Boolean(emptySection));
  for (const section of document.querySelectorAll('[data-empty]')) section.hidden = section.dataset.empty !== emptySection;
  el('shared-empty-import').hidden = tab !== 'browse' || collection !== 'shared' || Boolean(emptySection);
  // A record that cannot be read is an item too, and its owner needs the buttons of the header.
  const isVaultEmpty = tab === 'home' && !view.length && !everywhere
    && rows.every(({ info, conflict }) => info && !conflict);
  el('shell').classList.toggle('vault-empty-layout', isVaultEmpty);
  el('vault-empty').hidden = !isVaultEmpty;
  renderTips();
  if (isVaultEmpty || emptySection) {
    el('records').replaceChildren();
    return;
  }
  if (!shown.length) {
    const empty = node('div', '', 'empty');
    const glyph = node('span', '', 'empty-icon');
    const searched = view.length || everywhere;
    glyph.append(node('span', '', searched ? 'icon icon-search-line' : 'icon icon-empty-folder'));
    glyph.setAttribute('aria-hidden', 'true');
    const inFolder = !searched && folder && layout.wide() && rows.find(row => row.id === folder)?.info?.title;
    if (!inFolder) empty.append(glyph);
    empty.append(node('h3', searched ? t('account.noMatch') : inFolder ? t('folder.isEmpty', { name: inFolder }) : t('account.empty')),
      node('p', searched ? t('account.trySearch') : t(inFolder ? 'folder.fill' : 'account.first'), 'muted'));
    el('records').replaceChildren(empty);
    return;
  }
  const list = document.createDocumentFragment();
  const wide = layout.wide();
  if (wide) list.append(listHead(shown));
  el('records').classList.toggle('with-folders', showsFolders());
  let previous;
  for (const row of shown) {
    const letter = groupLetter(row.info?.title, language());
    if (!wide && mode === 'title' && letter !== previous) list.append(node('h3', letter, 'letter-divider'));
    list.append(renderRecord(row, folderCounts.get(row.id) ?? 0));
    previous = letter;
  }
  el('records').replaceChildren(list);
  reserveRows();
  if (wide) renderCollectionSelection(shown);
  markOpenRecord();
}

/** The row of the item in the panel beside the list. */
function markOpenRecord() {
  const id = besideList() ? recordViewRow?.id : undefined;
  for (const control of el('records').querySelectorAll('button.record-open')) {
    if (id && control.dataset.recordId === id) control.setAttribute('aria-current', 'true');
    else control.removeAttribute('aria-current');
  }
}

function websiteLink(site, label) {
  const link = node('a', label);
  link.href = site.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  if (desktop || android) {
    link.onclick = event => {
      event.preventDefault();
      void action(null, async () => {
        if (desktop) await invoke('open_website', { address: site.href });
        else await devicePlugin.openWebsite({ address: site.href });
      });
    };
  }
  return link;
}

function websiteTone(site) {
  if (!site) return '';
  const host = site.hostname.replace(/^www\./, '');
  if (/(^|\.)amazon\.(com|ca|de|fr|it|es|in|ae|sa|co\.uk|co\.jp|com\.au)$/.test(host)) return 'amber';
  if (/(^|\.)(netflix|youtube)\.com$/.test(host)) return 'red';
  if (/(^|\.)(google|microsoft|facebook|paypal)\.com$/.test(host)) return 'blue';
  return ['blue', 'violet', 'green'][Array.from(host).reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 3];
}

const knownSites = [
  ['facebook.com', 'facebook', 'فيسبوك|فيس بوك'],
  ['amazon.com', 'amazon', 'أمازون|امازون'],
  ['instagram.com', 'instagram', 'إنستغرام|انستغرام|انستقرام|إنستجرام'],
  ['youtube.com', 'youtube', 'يوتيوب'],
  ['x.com', 'x', 'إكس|اكس|تويتر|twitter'],
  ['google.com', 'google', 'جوجل|غوغل|قوقل'],
  ['microsoft.com', 'microsoft', 'مايكروسوفت|مايكروسافت'],
  ['whatsapp.com', 'whatsapp', 'واتساب|واتس اب'],
  ['tiktok.com', 'tiktok', 'تيك توك|تيكتوك'],
  ['paypal.com', 'paypal', 'باي بال|بايبال'],
  ['netflix.com', 'netflix', 'نتفلكس|نتفليكس'],
];

function namedSite(value) {
  const name = value.trim().toLowerCase();
  const site = knownSites.find(([, brand, aliases]) => brand === name || aliases.split('|').includes(name));
  return site ? 'https://' + (site[0] === 'x.com' ? '' : 'www.') + site[0] : '';
}

function recognizedSite(value) {
  const named = namedSite(value);
  if (named) return named;
  const candidate = value.trim();
  if (!/^(?:https?:\/\/)?[^\s/@]+\.[a-z]{2,}(?:[/?#].*)?$/i.test(candidate)) return '';
  return safeWebsite(candidate)?.href.replace(/\/$/, '') ?? '';
}

const loadedIcons = new Map();
function loadIcon(source) {
  if (!loadedIcons.has(source)) {
    const pending = new Promise(resolve => {
      const image = new Image();
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      image.onload = () => resolve(image);
      image.onerror = () => {
        loadedIcons.delete(source);
        resolve(null);
      };
      image.src = source;
    });
    loadedIcons.set(source, pending);
  }
  return loadedIcons.get(source);
}

let installedAppIcons;
function getInstalledAppIcons() {
  installedAppIcons ??= devicePlugin.installedAutofillApps()
    .then(({ apps }) => new Map(apps.map(app => [app.pkg, app.icon])))
    .catch(() => {
      installedAppIcons = undefined;
      return new Map();
    });
  return installedAppIcons;
}

async function showAccountIcon(box, info) {
  const addresses = [info?.url, ...(info?.websites ?? [])];
  const apps = linkedApps(info);
  const packages = [...apps.map(app => app.pkg), ...addresses.map(androidIconPackage)].filter(Boolean);
  const savedIcon = apps.find(app => app.icon)?.icon;
  const appIcons = android && packages.length && !savedIcon ? await getInstalledAppIcons() : null;
  const nativeIcon = savedIcon ?? (appIcons && packages.map(pkg => appIcons.get(pkg)).find(Boolean));
  const passkeySite = info?.siteKey?.rp ? safeWebsite('https://' + info.siteKey.rp) : undefined;
  const site = addresses.map(safeWebsite).find(Boolean)
    ?? passkeySite ?? safeWebsite(namedSite(info?.title ?? ''));
  const host = site?.hostname;
  const brand = host && knownSites.find(([domain]) => host === domain || host.endsWith('.' + domain))?.[1];
  const sources = [nativeIcon, brand && new URL('./site-' + brand + '.svg', import.meta.url).href];
  if (site) {
    if (!android && site.protocol === 'https:') {
      sources.push(new URL('/favicon.ico', site.origin).href,
        'https://www.google.com/s2/favicons?sz=64&domain=' + encodeURIComponent(host));
    }
    sources.push(providerSiteIcon(site));
  }
  for (const source of sources.filter(Boolean)) {
    const image = await loadIcon(source);
    if (image) {
      box.classList.remove(badgeOf('password').tone);
      box.replaceChildren(image.cloneNode());
      return;
    }
  }
}

function folderCountLabel(count) {
  return t('folder.count.' + new Intl.PluralRules(language()).select(count), { count: number(count) });
}

function itemIcon(info) {
  const type = info?.type || 'password';
  const badge = type === 'folder' ? { icon: 'icon-folder-filled', tone: '' }
    : badgeOf(info?.siteKey || info?.hasSiteKey ? 'passkey' : type === 'sharedItem' ? 'shared' : type, info?.documentKind);
  const box = node('span', '', `item-icon type-${type} ${badge.tone}`.trimEnd());
  box.setAttribute('aria-hidden', 'true');
  box.append(node('i', '', 'icon ' + badge.icon));
  if (type === 'password' && preference('siteIcons') === 'true' &&
      preference('hideIdentifiers') !== 'true') {
    void showAccountIcon(box, info);
  }
  return box;
}

function trashExpiryLabel(item) {
  const days = trashDaysRemaining(item);
  const plural = new Intl.PluralRules(language()).select(days);
  return t('trash.expiresIn.' + plural, { count: number(days) });
}

function renderRecord(row, folderCount) {
  const { info } = row;
  const title = info?.title || t(row.unreadable ? 'account.unreadable' : 'account.deletedTitle');
  const tile = node('article', '', 'record');
  const primary = button('', () => {
    if (row.conflict) return void review(row);
    if (!info || info.trashed) return void showItem(row);
    noteItemUse(row.id);
    if (info.type === 'folder') return openCollection('folder', row.id);
    void openRecordView(row);
  }, 'record-open');
  primary.dataset.recordId = row.id;
  const body = node('span', '', 'record-body');
  const name = node('span', title, 'record-name');
  name.dir = 'auto';
  body.append(name);
  const identifier = preference('hideIdentifiers') !== 'true' && (info?.email || info?.username);
  if (info?.type === 'folder') {
    body.append(node('small', folderCountLabel(folderCount), 'folder-item-count'));
  }
  if (row.conflict) body.append(node('small', t('conflict.title')));
  else if (info?.trashed) {
    if (identifier) body.append(node('small', identifier));
    const expiry = trashExpiryLabel(info);
    if (identifier || info.type === 'folder') tile.title = expiry;
    else body.append(node('small', expiry));
  } else if (info?.type === 'sharedItem') {
    const partner = info.direction === 'incoming'
      ? (info.senderEmail ? t('shared.directionIncoming', { email: info.senderEmail }) : t('shared.filterIncoming'))
      : (info.recipientEmail ? t('shared.directionOutgoing', { email: info.recipientEmail }) : t('shared.filterOutgoing'));
    const statusKey = info.status === 'revoked'
      ? 'shared.statusRevoked'
      : info.expiresAt && Date.now() > info.expiresAt ? 'shared.statusExpired' : 'shared.statusActive';
    const statusClass = info.status === 'revoked' || (info.expiresAt && Date.now() > info.expiresAt) ? 'is-revoked' : 'is-active';
    const metaLine = node('small', `${partner} · `);
    metaLine.append(node('span', t(statusKey), `share-status-badge ${statusClass}`));
    body.append(metaLine);
  } else if (info?.type === 'document') {
    const reminder = getDocumentReminderState(info, Date.now());
    const subParts = [t('document.' + (info.documentKind || 'other'))];
    if (info.documentExpiry) subParts.push(info.documentExpiry);
    const metaLine = node('small', subParts.join(' · '));
    if (reminder.status === 'expired') {
      metaLine.append(' ', node('span', t('document.expiredBadge'), 'doc-expiry-badge is-expired'));
    } else if (reminder.status === 'reminder_due') {
      metaLine.append(' ', node('span', t('document.reminderDue'), 'doc-expiry-badge is-due'));
    } else if (reminder.status === 'due_soon') {
      metaLine.append(' ', node('span', t('document.dueSoonBadge', { count: number(reminder.daysRemaining) }), 'doc-expiry-badge is-due'));
    }
    body.append(metaLine);
  } else if (identifier) body.append(node('small', identifier));
  if (selectingItems()) {
    const label = node('label', '', 'record-open record-check');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.disabled = Boolean(row.conflict); // Its two versions come first.
    checkbox.value = row.id;
    checkbox.checked = selectedRows.has(row.id);
    checkbox.onchange = () => toggleRowSelection(row.id, checkbox.checked);
    label.append(checkbox, itemIcon(info), body);
    tile.append(label);
    return tile;
  }
  primary.append(itemIcon(info), body);
  tile.append(primary);
  if (!row.conflict && !info?.trashed && ['password', 'note'].includes(info?.type)) {
    const isNote = info.type === 'note';
    // On a phone a long press selects the item, and only the keys copy.
    if (selectsItems()) keysToCopy(primary, () => void copyField(row, isNote ? 'notes' : 'password'));
    else bindFieldCopy(primary, row, isNote ? 'notes' : 'password');
  }
  const more = button('', () => void showItem(row), 'more-item');
  const moreIcon = node('span', '', 'icon icon-more');
  moreIcon.setAttribute('aria-hidden', 'true');
  more.append(moreIcon);
  more.setAttribute('aria-label', t('item.actions'));
  if (layout.wide()) {
    const site = !row.conflict && !info?.trashed && info?.type === 'password' && safeWebsite(info.url);
    if (site) {
      const launch = websiteLink(site, '');
      launch.className = 'launch-item';
      launch.title = t('item.launch');
      launch.setAttribute('aria-label', `${t('item.launch')}: ${title}`);
      launch.append(node('span', '', 'icon icon-launch'));
      tile.append(launch);
    }
    const box = node('input');
    box.type = 'checkbox';
    box.disabled = row.conflict || !info;
    box.dataset.select = row.id;
    box.setAttribute('aria-label', t('list.selectItem', { title }));
    box.onchange = () => toggleRowSelection(row.id, box.checked);
    tile.prepend(box);
    const used = lastUsed[row.id];
    tile.append(node('span', !used ? t('list.never') : Date.now() - used < 60_000 ? t('list.justNow') : timeAgo(used, language()), 'record-used'));
    if (showsFolders()) {
      const place = node('span', '', 'record-folder');
      place.append(node('bdi', folderName(row) || '-'));
      tile.append(place);
    }
    if (info?.trashed && !row.conflict) {
      tile.classList.add('is-trashed');
      tile.title = trashExpiryLabel(info);
      const mark = node('span', '', 'icon icon-trash-solid');
      mark.setAttribute('aria-hidden', 'true');
      name.append(mark);
      // Restore and Delete stand in the row itself. A click on the row still opens its menu.
      const act = (key, icon, className, handler) => {
        const control = button('', handler, className);
        control.append(node('span', '', 'icon ' + icon));
        control.title = t(key);
        control.setAttribute('aria-label', `${t(key)}: ${title}`);
        return control;
      };
      tile.append(act('item.restore', 'icon-trash-off', 'launch-item', () => void action(null, () => changeItem(row, { trashed: false, trashedAt: 0 }))),
        act('item.purge', 'icon-trash-solid', 'more-item', () => confirmRemove(row)));
      return tile;
    }
  }
  tile.append(more);
  return tile;
}

let recordViewRow;
let recordViewRequest = 0;
// On a wide enough page an item opens in a panel, and the list stays beside it.
const panelRoom = matchMedia('(min-width: 1080px)');
const besideList = () => layout.wide() && panelRoom.matches && (tab === 'home' || tab === 'browse');
panelRoom.addEventListener('change', () => {
  if (!session || !layout.wide()) return;
  renderWorkspace();
  renderRows();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || !recordViewRow || !besideList() || navigation.topDialog()) return;
  if (event.target === el('search') && el('search').value) return;
  navigation.back();
});

function clearRecordView() {
  recordViewRequest++;
  hideRecordCode?.();
  hideRecordCode = undefined;
  el('password-view-fields').replaceChildren();
  recordViewRow = undefined;
  el('note-view').hidden = true;
  el('note-view-title').textContent = '';
  el('note-view').classList.remove('passkey-view');
  el('note-view-brief').replaceChildren();
  delete el('note-view').dataset.siteTone;
}

// `from` is the dialog page the record was opened from, and how to open that page again.
async function openRecordView(row, focus = true, from = undefined) {
  const worker = session;
  const ticket = ++recordViewRequest;
  hideRecordCode?.();
  if (!worker) return;
  await action(null, async () => {
    const item = await worker.call('detail', row.id, row.envelope);
    if (session !== worker || recordViewRequest !== ticket || !item) return;
    // Another item in the panel takes the place of the first, so its button closes the panel.
    if (focus && (from || notificationsOpen || !recordViewRow || !besideList())) navigation.visit({ ...currentPage(), notifications: false, record: row.id }, from?.reopen);
    if (focus) notificationsOpen = false;
    from?.dialog.close();
    recordViewRow = row;
    const passkeyView = collection === 'passkey' && Boolean(item.siteKey?.rp);
    el('note-view').classList.toggle('passkey-view', passkeyView);
    el('note-view-title').textContent = passkeyView ? item.siteKey.rp : item.title;
    const passkeySite = passkeyView ? safeWebsite('https://' + item.siteKey.rp) : undefined;
    el('record-view-icon').replaceChildren(itemIcon(passkeySite
      ? { ...item, url: passkeySite.href } : item));
    el('note-view-brief').replaceChildren(el('record-view-icon').firstElementChild.cloneNode(true),
      Object.assign(node('span', el('note-view-title').textContent), { dir: 'auto' }));
    const site = passkeySite ?? (item.type === 'password' && [item.url, ...item.websites].map(safeWebsite).find(Boolean));
    el('note-view').dataset.siteTone = websiteTone(site);
    el('note-view-email-warning').hidden = !usesUndeliveredEmail(item);
    // Something shared stays with the person who shared it, so it takes no file, no change and no new share.
    for (const id of ['note-edit', 'note-attach', 'note-share']) el(id).hidden = item.type === 'sharedItem';
    renderItemFields(item, row, worker, ticket);
    el('note-view-dates').textContent = item.modifiedAt > 0 ? t('item.lastEdited', {
      date: new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' }).format(item.modifiedAt) }) : '';
    renderWorkspace();
    markOpenRecord();
    if (focus) {
      if (besideList()) el('note-view').scrollTop = 0;
      else el('note-view').scrollIntoView({ block: 'start' });
      el('note-view-title').focus({ preventScroll: true });
    }
  });
}
el('note-back').onclick = navigation.back;
// Once the name of an item has left the panel, its top bar shows it.
el('note-view').addEventListener('scroll', () => el('note-view').classList.toggle('scrolled',
  el('note-view-title').getBoundingClientRect().bottom < el('note-back').getBoundingClientRect().bottom), { passive: true });
el('note-attach').onclick = () => { if (recordViewRow) void openAttachmentsDialog(recordViewRow); };
el('note-share').onclick = () => { if (recordViewRow) void openShareDialog(recordViewRow); };
el('note-edit').onclick = () => { if (recordViewRow) void openEditor(recordViewRow); };
el('note-more').onclick = () => { if (recordViewRow) void showItem(recordViewRow); };

function clearPasswordHistoryView() {
  historyViewRow = undefined;
  historyRevealAll = false;
  historyViewRequest++;
  el('history-account-header').replaceChildren();
  el('history-list').replaceChildren();
  el('history-empty').hidden = true;
}

async function openPasswordHistoryScreen(row, visit = true) {
  const worker = session;
  const ticket = ++historyViewRequest;
  if (!worker || !row) return;
  await action(null, async () => {
    const item = await worker.call('detail', row.id, row.envelope);
    if (session !== worker || historyViewRequest !== ticket || !item) return;
    if (visit && !layout.wide()) navigation.visit({ ...currentPage(), passwords: row.id });
    historyViewRow = row;
    historyRevealAll = false;
    await renderPasswordHistoryScreen(item, row, worker, ticket);
    if (session !== worker || historyViewRow !== row) return;
    renderWorkspace();
    if (layout.wide()) {
      if (!el('history-box').open) el('history-box').showModal();
      return;
    }
    el('password-history-view').scrollIntoView({ block: 'start' });
  });
}

async function renderPasswordHistoryScreen(item, row, worker, ticket) {
  const header = el('history-account-header');
  const meta = node('div', '', 'history-account-meta');
  meta.append(node('strong', item.title), item.username ? node('small', item.username, 'muted') : null);
  header.replaceChildren(itemIcon(item), ...[meta]);

  const toggleBtn = el('history-toggle-all');
  toggleBtn.setAttribute('aria-pressed', String(historyRevealAll));
  toggleBtn.setAttribute('aria-label', t(historyRevealAll ? 'history.hideAll' : 'history.showAll'));
  toggleBtn.querySelector('.history-eye-slash')?.toggleAttribute('hidden', !historyRevealAll);

  const listEl = el('history-list');
  const entries = item.passwordHistory ?? [];
  el('history-empty').hidden = entries.length > 0;
  if (!entries.length) {
    listEl.replaceChildren();
    return;
  }

  const secretValues = historyRevealAll
    ? await Promise.all(entries.map((_, index) => worker.call('historyPassword', row.id, row.envelope, index)))
    : [];
  if (session !== worker || historyViewRequest !== ticket) return;

  const nodes = entries.map((entry, index) => {
    const rowEl = node('div', '', 'history-screen-entry');
    const infoCol = node('div', '', 'history-entry-meta');
    const secretText = historyRevealAll && secretValues[index] ? secretValues[index] : '••••••••••••';
    const secretNode = node('span', secretText, 'history-secret');
    secretNode.dir = 'ltr';
    const dateText = entry.changedAt
      ? new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'medium' }).format(entry.changedAt)
      : '—';
    const editorText = entry.updatedByEmail
      ? t('history.editedBy', { email: entry.updatedByEmail })
      : t('history.editedLocal');
    infoCol.append(secretNode, node('small', dateText, 'muted'), node('small', editorText, 'muted'));

    const actions = node('div', '', 'history-entry-actions');
    const copyBtn = button(t('history.copy'), () => {
      const active = () => session === worker && historyViewRequest === ticket && rowEl.isConnected;
      void copySecret(worker, worker.call('historyPassword', row.id, row.envelope, index), 'clipboard.copied', active);
    }, 'plain');
    const restoreBtn = button(t('history.restore'), () => void action(null, async () => {
      if (session !== worker || !profile) return;
      const historic = await worker.call('historyPassword', row.id, row.envelope, index);
      if (!historic || session !== worker) return;
      const latest = await worker.call('open', row.id, row.envelope);
      if (!latest || session !== worker) return;
      const editorEmail = user?.email || '';
      const nextHistory = appendPasswordHistory(
        latest.password,
        latest.passwordHistory,
        historic,
        latest.passwordChangedAt || latest.modifiedAt || Date.now(),
        editorEmail,
      );
      const now = Date.now();
      const envelope = await worker.call('seal', row.id, row.envelope.revision + 1, {
        ...latest,
        password: historic,
        passwordChangedAt: now,
        lastUpdatedByEmail: editorEmail,
        passwordHistory: nextHistory,
        modifiedAt: now,
      });
      if (session !== worker) return;
      breachedAccounts.delete(row.id);
      await store.commit(profile.id, row.id, row.envelope, envelope);
      if (session !== worker) return;
      message('history.restored');
      await refresh();
      const updatedRow = rows.find(r => r.id === row.id);
      if (updatedRow) {
        historyViewRow = updatedRow;
        const freshDetail = await worker.call('detail', updatedRow.id, updatedRow.envelope);
        if (session === worker && freshDetail) {
          await renderPasswordHistoryScreen(freshDetail, updatedRow, worker, ticket);
        }
      }
      void runSync();
    }, restoreBtn), 'plain');
    actions.append(copyBtn, restoreBtn);
    rowEl.append(infoCol, actions);
    return rowEl;
  });
  listEl.replaceChildren(...nodes);
}

el('history-back').onclick = navigation.back;
el('history-box').addEventListener('close', clearPasswordHistoryView);
const historyPage = () => Boolean(historyViewRow) && !layout.wide(); // A laptop shows it in a box.
el('history-toggle-all').onclick = () => {
  const worker = session;
  const row = historyViewRow;
  if (!worker || !row) return;
  historyRevealAll = !historyRevealAll;
  const ticket = ++historyViewRequest;
  void action(null, async () => {
    const item = await worker.call('detail', row.id, row.envelope);
    if (session === worker && historyViewRequest === ticket && item) {
      await renderPasswordHistoryScreen(item, row, worker, ticket);
    }
  });
};

const ADDRESS = ['street', 'unit', 'city', 'region', 'postal', 'country'];
const MASK = '••••••••';

/** The page of every kind of item: a card with its own fields, and one with its note and its files. Nothing empty shows. */
function renderItemFields(item, row, worker, ticket) {
  hideRecordCode?.();
  hideRecordCode = undefined;
  const own = node('div', '', 'item-card'), extra = node('div', '', 'item-card');
  const shared = item.type === 'sharedItem';
  const source = shared ? item.payload ?? {} : item;
  const shows = value => session === worker && recordViewRequest === ticket && value.isConnected;
  const read = (field, index) => shared ? worker.call('sharedField', row.id, row.envelope, field, index)
    : field === 'customFields' ? worker.call('customFieldValue', row.id, row.envelope, index)
      : worker.call('field', row.id, row.envelope, field);
  const place = () => {
    el('password-view-fields').replaceChildren(...[own, extra].filter(card => card.childElementCount));
    el('note-view').querySelector('.note-view-body').hidden = !own.childElementCount && !extra.childElementCount && el('note-view-email-warning').hidden;
  };
  const section = (label, text, into = own) => {
    const card = node('section', '', 'item-field password-view-card');
    const value = node('p', text);
    value.dir = 'auto';
    card.append(node('small', t(label)), value);
    into.append(card);
    return { card, value };
  };
  // Here a short press copies too. A press on a link or a button does what it says, and marked text stays marked.
  const bindTap = (target, copy) => {
    bindCopy(target, copy);
    target.addEventListener('click', event => {
      if (event.target.closest('a, button, summary') || event.target.closest('[data-press-copy]') !== target || !getSelection().isCollapsed) return;
      copy();
    });
    // A laptop shows this button while the pointer is on the field.
    if (!target.classList.contains('item-field')) return;
    const control = button('', copy, 'field-copy wide-only');
    const name = target.querySelector('small').textContent;
    control.setAttribute('aria-label', `${t('history.copy')}: ${name}`);
    control.title = t('history.copy');
    control.append(node('i', '', 'icon icon-copy'));
    target.append(control);
  };
  const bindValue = (target, field, index) => bindTap(target, shared || field === 'customFields'
    ? () => void copySecret(worker, read(field, index), 'item.copied', () => shows(target))
    : () => void copyField(row, field, index, () => shows(target)));
  function hide(card, value, field, mask = MASK, index = undefined) {
    const eye = el('eye-line').content.firstElementChild.cloneNode(true);
    const slash = eye.querySelector('.editor-eye-slash');
    const dots = hidden => value.classList.toggle('hidden-value', hidden && /^•+$/.test(mask));
    dots(true);
    const reveal = fieldReveal(value, row, field, mask, () => shows(value), visible => {
      slash.toggleAttribute('hidden', !visible);
      dots(!visible);
    }, () => read(field, index));
    slash.hidden = true;
    reveal.append(eye);
    card.append(reveal);
  }
  const field = (name, label, secret = false, mask = MASK) => {
    if (!source[name]) return;
    const { card, value } = section(label, secret ? mask : source[name]);
    if (secret) hide(card, value, name, mask);
    bindValue(card, name);
  };
  const finish = () => {
    const inFolder = folderName(row);
    if (inFolder) {
      const open = button('', () => openCollection('folder', item.folderId), 'item-field password-view-card folder-row');
      const line = node('span', '', 'folder-line');
      line.append(node('i', '', 'icon icon-folder-filled'), Object.assign(node('span', inFolder), { dir: 'auto' }));
      open.append(node('small', t('item.folder')), line, node('span', t('item.openFolder'), 'field-open wide-only'));
      extra.append(open);
    }
    recordFolderName = inFolder;
    if (source.notes) {
      const { card } = section('item.noteText', source.notes, extra);
      bindValue(card, 'notes');
    }
    if (item.attachments?.length) {
      const files = node('section', '', 'item-field password-view-card');
      files.append(node('small', t('item.files')), ...item.attachments.map(att => {
        const file = node('div', '', 'file-line');
        const about = node('span');
        about.append(Object.assign(node('strong', att.name), { dir: 'auto' }), node('small', `${number(Math.max(1, Math.round(att.size / 1024)))} KB`));
        const save = button('', () => void downloadEncryptedAttachment(row, att), 'file-save');
        save.setAttribute('aria-label', `${t('attach.download')}: ${att.name}`);
        save.append(node('i', '', 'icon icon-tabler-download'));
        file.append(about, save);
        return file;
      }));
      extra.append(files);
    }
    place();
  };
  if (collection === 'passkey' && item.siteKey?.rp) {
    const dateValue = item.siteKey.createdAt || item.modifiedAt;
    if (Number.isFinite(dateValue) && dateValue > 0) {
      section(item.siteKey.createdAt ? 'passkey.created' : 'passkey.saved',
        new Intl.DateTimeFormat(language(), { dateStyle: 'long', timeStyle: 'short' }).format(dateValue));
    }
    field('username', 'editor.username');
    if (item.siteKey.id) own.append(button(t('passkey.copyId'), () => {
      void copySecret(worker, Promise.resolve(item.siteKey.id), 'item.copied',
        () => recordViewRequest === ticket && recordViewRow === row);
    }, 'plain'));
    const site = safeWebsite('https://' + item.siteKey.rp);
    if (site) {
      const { value } = section('passkey.website', site.hostname);
      const link = websiteLink(site, site.hostname);
      link.className = 'credential-website-link';
      value.replaceChildren(link);
    }
    return finish();
  }
  field('cardholder', 'card.holder');
  field('cardNumber', 'card.number', true, source.cardLastFour ? '•••• ' + source.cardLastFour : MASK);
  field('expiry', 'card.expiry');
  field('cardCode', 'card.code', true, '••••');
  field('cardPin', 'card.pin', true, '••••');
  field('cardPostal', 'card.postal');
  for (const [name, label] of Object.entries(contactFields)) if (!ADDRESS.includes(name)) field(name, label);
  const address = ADDRESS.filter(name => source[name]);
  if (address.length) {
    const { card, value } = section('contact.address', '');
    value.removeAttribute('dir');
    bindTap(card, () => void copySecret(worker, Promise.resolve(address.map(name => source[name]).join('\n')), 'item.copied', () => shows(card)));
    value.append(...address.map(name => {
      const line = node('span', source[name], 'address-line');
      line.dir = 'auto';
      line.tabIndex = 0;
      line.setAttribute('role', 'button');
      bindValue(line, name);
      return line;
    }));
  }
  if (item.type === 'document') section('document.kind', t('document.' + item.documentKind));
  for (const [name, label] of Object.entries(documentFields)) field(name, label, name === 'documentNumber');
  field('username', 'editor.username');
  field('password', 'field.password', true, layout.wide() ? MASK + MASK + '•' : MASK);
  if (item.password) {
    const breachCount = breachedAccounts.get(row.id) ?? 0;
    if (breachCount > 0) {
      const { value: breachEl } = section('breach.title', t('breach.exposures', { count: number(breachCount) }));
      breachEl.classList.add('breach-alert');
    }
    const { value: health } = section('tool.health', t('health.checking'));
    void worker.call('health', rows.filter(entry => entry.info?.type === 'password')
      .map(({ id, envelope }) => ({ id, envelope })), Date.now(), row.id).then(findings => {
      if (session !== worker || recordViewRequest !== ticket) return;
      const result = findings.find(finding => finding.id === row.id);
      const badges = ['weak', 'reused', 'old', 'unknownAge'].filter(key => result?.[key]).map(key => t('health.' + (key === 'weak' ? 'weakPassword' : key)));
      health.textContent = badges.length ? badges.join(' · ') : t('health.strong');
      health.classList.toggle('password-health-strong', !badges.length);
      health.classList.toggle('password-health-weak', Boolean(result?.weak));
    }).catch(() => {
      if (session === worker && recordViewRequest === ticket) health.textContent = t('error.generic');
    });
    if (item.passwordHistory?.length) {
      const details = node('details', '', 'password-history');
      details.append(node('summary', t('history.title', { count: number(item.passwordHistory.length) })));
      const list = node('div', '', 'password-history-list');
      item.passwordHistory.forEach((entry, index) => {
        const histRow = node('div', '', 'password-history-row');
        const meta = node('div', '', 'password-history-meta');
        const dateText = entry.changedAt
          ? new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' }).format(entry.changedAt)
          : '—';
        const masked = node('span', '••••••••', 'password-history-value');
        masked.dir = 'ltr';
        const editorNote = entry.updatedByEmail
          ? t('history.editedBy', { email: entry.updatedByEmail })
          : t('history.editedLocal');
        meta.append(node('small', `${dateText} · ${editorNote}`, 'muted'), masked);
        const actions = node('div', '', 'password-history-actions');
        let shown = false;
        const revealBtn = button(t('action.show'), async () => {
          if (session !== worker || recordViewRequest !== ticket) return;
          if (shown) {
            masked.textContent = '••••••••';
            shown = false;
            revealBtn.textContent = t('action.show');
            return;
          }
          revealBtn.disabled = true;
          try {
            const secret = await worker.call('historyPassword', row.id, row.envelope, index);
            if (session !== worker || recordViewRequest !== ticket || !masked.isConnected) return;
            if (secret) {
              masked.textContent = secret;
              shown = true;
              revealBtn.textContent = t('action.hide');
            }
          } finally {
            revealBtn.disabled = false;
          }
        }, 'plain');
        const copyBtn = button(t('account.copy'), () => {
          const active = () => session === worker && recordViewRequest === ticket && histRow.isConnected;
          void copySecret(worker, worker.call('historyPassword', row.id, row.envelope, index), 'clipboard.copied', active);
        }, 'plain');
        const restoreBtn = button(t('history.restore'), () => void action(null, async () => {
          if (session !== worker || !profile) return;
          const historic = await worker.call('historyPassword', row.id, row.envelope, index);
          if (!historic || session !== worker) return;
          const latest = await worker.call('open', row.id, row.envelope);
          if (!latest || session !== worker) return;
          const editorEmail = user?.email || '';
          const nextHistory = appendPasswordHistory(latest.password, latest.passwordHistory, historic, latest.passwordChangedAt || latest.modifiedAt || Date.now(), editorEmail);
          const now = Date.now();
          const envelope = await worker.call('seal', row.id, row.envelope.revision + 1, {
            ...latest,
            password: historic,
            passwordChangedAt: now,
            lastUpdatedByEmail: editorEmail,
            passwordHistory: nextHistory,
            modifiedAt: now,
          });
          if (session !== worker) return;
          breachedAccounts.delete(row.id);
          await store.commit(profile.id, row.id, row.envelope, envelope);
          if (session !== worker) return;
          message('history.restored');
          await refresh();
          void runSync();
        }, restoreBtn), 'plain');
        actions.append(revealBtn, copyBtn, restoreBtn);
        histRow.append(meta, actions);
        list.append(histRow);
      });
      const openFullBtn = button(t('history.view'), () => void openPasswordHistoryScreen(row), 'plain');
      details.append(list, openFullBtn);
      own.append(details);
    }
  }
  if (shared) field('totp', 'item.code', true);
  else if (item.totp && authenticatorEnabled()) {
    const { card, value } = section('item.code', '');
    hideRecordCode = renderTotp(card, value, row,
      () => session === worker && recordViewRequest === ticket && !document.hidden && !document.querySelector('dialog:modal'));
  }
  for (const [index, website] of [source.url, ...source.websites ?? []].entries()) {
    if (!website) continue;
    const { card, value } = section('field.website', website);
    if (index && shared) bindTap(card, () => void copySecret(worker, Promise.resolve(website), 'item.copied', () => shows(card)));
    else bindValue(card, index === 0 ? 'url' : 'websites', index ? index - 1 : undefined);
    const site = safeWebsite(website);
    if (!site) continue;
    const link = websiteLink(site, website);
    link.className = 'credential-website-link';
    link.append(Object.assign(node('span', '↗'), { ariaHidden: 'true' }));
    value.replaceChildren(link);
  }
  for (const [index, custom] of (source.customFields ?? []).entries()) {
    const { card, value } = section('', custom.secret ? MASK : custom.value);
    card.querySelector('small').textContent = custom.label;
    if (custom.secret) hide(card, value, 'customFields', MASK, index);
    if (custom.secret) bindValue(card, 'customFields', index);
    else bindTap(card, () => void copySecret(worker, Promise.resolve(custom.value), 'item.copied', () => shows(card)));
  }
  if (shared && item.direction === 'incoming' && item.status === 'active') {
    own.append(button(t('shared.saveToVault'), () => void saveIncomingShareToVault(row), 'plain'));
  }
  finish();
}

function closeItem() {
  el('item-view').close();
  el('item-content').replaceChildren();
}

/** The menu of an item, a folder or something in Trash. */
async function showItem(row) {
  hideRecordCode?.();
  if (row.conflict) return review(row);
  const worker = session;
  if (!worker || !row.info) return;
  await action(null, async () => {
    const item = await worker.call('detail', row.id, row.envelope);
    const dialog = el('item-view');
    if (session !== worker || !item || dialog.open) return;
    const content = el('item-content');
    const header = node('div', '', 'item-view-header');
    const title = node('h2', item.title);
    title.id = 'item-view-title';
    title.dir = 'auto';
    const caption = node('div');
    caption.append(title);
    if (item.type === 'document') caption.append(node('small', t('document.' + item.documentKind)));
    if (item.username && preference('hideIdentifiers') !== 'true') {
      const user = node('small', item.username);
      bindFieldCopy(user, row, 'username');
      caption.append(user);
    }
    if (item.type === 'contact' && item.fullName && preference('hideIdentifiers') !== 'true') {
      const fullName = node('small', item.fullName);
      fullName.dir = 'auto';
      bindFieldCopy(fullName, row, 'fullName');
      caption.append(fullName);
    }
    if (item.type === 'card') {
      const lastFour = item.cardLastFour;
      if (lastFour) {
        const masked = node('small', '•••• ' + lastFour);
        masked.dir = 'ltr';
        caption.append(masked);
      }
    }
    if (item.type === 'folder' && !item.trashed) {
      const count = rows.filter(entry => entry.info?.folderId === row.id && !entry.info.trashed).length;
      caption.append(node('small', folderCountLabel(count), 'folder-item-count'));
    }
    if (row.info.trashed) caption.append(node('small', trashExpiryLabel(item)));
    dialog.classList.toggle('folder-menu', item.type === 'folder' && !item.trashed);
    const referenceMenu = !item.trashed && ['password', 'card', 'note', 'contact'].includes(item.type);
    dialog.classList.toggle('item-action-menu', referenceMenu);
    const close = button('×', closeItem, 'sheet-close');
    if (referenceMenu) close.replaceChildren(node('span', '', 'icon icon-menu-close'));
    close.setAttribute('aria-label', t('action.close'));
    header.append(itemIcon(item), caption, close);
    content.replaceChildren(header);
    function group(...controls) {
      const group = node('div', '', 'sheet-group');
      group.append(...controls.filter(Boolean));
      if (group.childElementCount) content.append(group);
    }
    function decorate(control, key, icon) {
      const glyph = node('span', '', 'icon icon-' + icon);
      glyph.setAttribute('aria-hidden', 'true');
      control.replaceChildren(glyph, node('span', t(key)));
      control.classList.add('sheet-action');
      return control;
    }
    function go(key, handler, style, icon = 'grid') {
      const control = button(t(key), () => { closeItem(); handler(); }, style);
      return decorate(control, key, icon);
    }
    const edit = go('account.edit', () => void openEditor(row), '', 'edit');
    const passkey = item.type === 'password' && Boolean(item.siteKey?.id);
    const site = safeWebsite(passkey && item.siteKey.rp ? 'https://' + item.siteKey.rp : item.url);
    if (row.info.trashed) {
      group(go('item.restore', () => void action(null, () => changeItem(row, { trashed: false, trashedAt: 0 }))),
        go('item.purge', () => confirmRemove(row), 'destructive'));
    } else {
      if (item.type === 'sharedItem') {
        if (item.direction === 'incoming' && item.status === 'active') {
          group(go('shared.saveToVault', () => void saveIncomingShareToVault(row), '', 'download'));
        }
        if (item.direction === 'outgoing' && item.status === 'active') {
          group(go('shared.revoke', () => void revokeSharedItemRow(row), 'destructive', 'shield'));
        }
        group(go('item.moveTrash', () => confirmRemove(row), 'destructive', 'trash'));
      } else if (item.type === 'folder') {
        group(go('folder.rename', () => void openEditor(row), '', 'edit'));
        group(go('folder.delete', () => confirmRemove(row), '', 'trash'));
      } else {
        if (item.type === 'password') {
          const launch = site ? websiteLink(site, '') : button('', () => message('item.noWebsite'));
          decorate(launch, 'item.launch', 'launch');
          if (site && !passkey) bindFieldCopy(launch, row, 'url');
          const copyUser = go('item.copyUser', () => void copyField(row, 'username'), '', 'copy');
          const copyPassword = !passkey && go('account.copy', () => void copyField(row, 'password'), '', 'password-menu');
          group(launch, copyUser, copyPassword, go('item.copyNote', () => void copyField(row, 'notes'), '', 'copy'));
        } else if (item.type === 'card') {
          group(...Object.entries(cardCopyLabels).map(([field, [label, icon]]) =>
            go(label, () => void copyField(row, field), '', icon)));
        } else if (item.type === 'note') {
          group(go('item.copyNote', () => void copyField(row, 'notes'), '', 'copy'));
        } else if (item.type === 'contact') {
          group(go('contact.copyFullName', () => void copyField(row, 'fullName'), '', 'person'));
        } else {
          group(
            item.notes && go('item.copyNote', () => void copyField(row, 'notes'), '', 'copy'),
            item.email && go('item.copyUser', () => void copyField(row, 'email'), '', 'copy'),
          );
        }

        const move = go('item.move', () => chooseFolder(item.folderId, folderId => {
          const latest = rows.find(entry => entry.id === row.id && entry.info && !entry.conflict);
          if (latest && folderId !== latest.info.folderId) void action(null, () => changeItem(latest, { folderId }));
        }), '', 'move');
        const showUnfile = !passkey && (['password', 'card', 'note'].includes(item.type) || (item.type !== 'contact' && item.folderId));
        group(move, showUnfile && go('item.unfile', () => {
          if (!item.folderId) return message('item.alreadyUnfiled');
          void action(null, () => changeItem(row, { folderId: '' }));
        }, '', 'unfile'));

        group(edit, item.type === 'contact' && go('contact.duplicate', () => void action(null, () => duplicateContact(row)), '', 'duplicate'));
        group(
          go('item.share', () => void openShareDialog(row), '', 'share-person'),
          go('item.shareAccess', () => void openManageShareDialog(row), '', 'manage-person'),
        );
        group(
          go('item.attach', () => void openAttachmentsDialog(row), '', 'clip-line'),
          item.type === 'password' && !passkey && go('history.view', () => void openPasswordHistoryScreen(row), '', 'clock-history'),
        );
        group(go('item.moveTrash', () => confirmRemove(row), '', 'trash-solid'));
      }
    }
    dialog.showModal();
  });
}
el('item-view').addEventListener('close', () => {
  if (!el('item-view').open) el('item-content').replaceChildren();
});

let currentPhoto = '';
let barPhoto = {};
let photoProfile;
let previewVersion = 0;
function photoImage(data) {
  const image = new Image(48, 48);
  image.className = 'vault-photo';
  image.alt = t('avatar.title');
  image.src = data;
  return image;
}
function renderPhoto(data) {
  currentPhoto = data;
  if (!data) barPhoto = {};
  el('header-avatar').replaceChildren(...(data ? [photoImage(data)] : []));
  el('header-avatar').hidden = !data;
  for (const id of ['profile-avatar', 'profile-tab-photo', 'laptop-photo']) {
    const fallback = node('span', '', id === 'profile-tab-photo' ? 'icon icon-nav-profile' : 'icon icon-users');
    const image = data && id !== 'laptop-photo' ? photoImage(data) : fallback; // The header of a laptop shows the letters.
    image.setAttribute('aria-hidden', 'true');
    el(id).replaceChildren(image);
    if (data && id === 'profile-tab-photo') void sharpen(image, data);
  }
}
/** Gives the small photo of the bottom bar its own version, so that it stays sharp. */
async function sharpen(image, data) {
  if (barPhoto.data !== data) barPhoto = { data, small: smallPhoto(data, 30) };
  const small = await barPhoto.small.catch(() => '');
  if (small && data === currentPhoto) image.src = small;
}
async function lockedPhoto(item, blocked = !mayUnlock()) {
  const ticket = ++previewVersion;
  const region = el('lock-avatar');
  const mayShow = item && !session && !blocked && !isOwnerless(item); // Else the photo could be of somebody else.
  // The page is made again a few times while it opens. The photo of the same vault stays meanwhile.
  if (!mayShow || region.dataset.vault !== item.id) {
    region.replaceChildren(lockInitials ? node('span', lockInitials) : node('span', '', 'icon icon-users'));
    delete region.dataset.vault;
  }
  if (!mayShow) return;
  const data = await loadPreview(item.id).catch(() => '');
  if (ticket !== previewVersion || session || selectedId !== item.id) return;
  if (!data.startsWith('data:image/webp;base64,')) {
    if (region.dataset.vault) region.replaceChildren(lockInitials ? node('span', lockInitials) : node('span', '', 'icon icon-users'));
    delete region.dataset.vault;
  } else if (region.querySelector('img')?.src !== data) {
    region.replaceChildren(photoImage(data));
    region.dataset.vault = item.id;
  }
}
async function updatePhoto(photo) {
  const worker = session, item = profile;
  if (!worker || !item) return;
  const previous = (await store.list(item.id)).find(record => record.id === avatarId);
  const revision = (previous?.conflict?.envelope.revision ?? previous?.envelope.revision ?? 0) + 1;
  const envelope = await worker.call('seal', avatarId, revision, { type: 'avatar', title: 'Vault photo', photo });
  if (session !== worker) return;
  await store.commit(item.id, avatarId, previous?.envelope, envelope, previous?.conflict);
  if (session !== worker) return;
  await refresh();
  void runSync();
}
el('profile-edit-photo').onclick = () => {
  if (!session) return;
  el('profile-image-title').textContent = t('avatar.edit');
  el('profile-take-photo').hidden = !matchMedia('(pointer: coarse)').matches;
  el('profile-remove-group').hidden = !currentPhoto;
  el('profile-image-sheet').showModal();
};
el('profile-gallery').onclick = () => {
  el('profile-image-sheet').close();
  markFilePickerPending();
  el('avatar-upload').click();
};
el('profile-take-photo').onclick = () => {
  el('profile-image-sheet').close();
  markFilePickerPending();
  el('avatar-camera').click();
};
el('profile-remove-image').onclick = () => {
  el('profile-image-sheet').close();
  void action(null, () => updatePhoto(''));
};
for (const id of ['avatar-upload', 'avatar-camera']) {
  el(id).onchange = event => {
    const file = event.target.files[0], worker = session;
    event.target.value = '';
    if (!file || !worker) return;
    void action(null, async () => {
      let photo;
      try { photo = await thumbnail(file); } catch { throw new VaultUiError('avatar.invalid'); }
      if (worker === session) await updatePhoto(photo);
    });
  };
}

const outsideKey = 'hirz.saved-outside';
const outsideMark = () => { try { return localStorage.getItem(outsideKey); } catch { return null; } };
let seenOutside = outsideMark();
let waitingAskedBy;
/** Android opens what waits only after the fingerprint or the screen lock. The Master Password is neither, so ask once. */
async function authorizeWaiting(worker, item) {
  if (document.hidden || waitingAskedBy === worker) return;
  waitingAskedBy = worker;
  const allowed = await devicePlugin.autofillAuthorize({ profile: item.id }).then(() => true, () => false);
  if (allowed && session === worker) await refresh();
}
/** Another window of the app may have saved a passkey or login, or one waits, while this vault stayed open. */
async function takeSavedOutside(saved = false) {
  const worker = session, item = profile;
  if (!android || !worker || !item) return;
  const { waiting } = await devicePlugin.autofillWaiting({ profile: item.id }).catch(() => ({}));
  if (session !== worker || (!saved && !waiting && outsideMark() === seenOutside)) return;
  seenOutside = outsideMark();
  waitingAskedBy = undefined;
  await refresh();
  void runSync();
}

/** Saves the logins that Android kept while this vault was locked. Tells whether the vault changed. */
async function takeAutofillChanges(worker, item, ticket) {
  let changed = false;
  const pending = await devicePlugin.autofillPending({ profile: item.id }).catch(error => {
    if (error?.code === 'AUTH_REQUIRED') void authorizeWaiting(worker, item).catch(() => message('error.generic'));
    return {};
  });
  for (const change of pending.changes ?? []) {
    if (worker !== session || ticket !== renderVersion) return changed;
    const id = change.recordId ?? change.token.slice(8).replaceAll('-', '');
    const existing = (await store.list(item.id)).find(row => row.id === id);
    if (existing?.conflict) continue;
    const previous = existing && await worker.call('open', id, existing.envelope);
    if (change.account ? !existing : change.recordId ? previous?.type === 'password' && !previous.trashed : !existing) {
      const data = mergeAutofillChange(change, previous, Date.now(), user?.email || '');
      if (previous && previous.password !== data.password) breachedAccounts.delete(id);
      const envelope = await worker.call('seal', id, (existing?.envelope.revision ?? 0) + 1, data);
      if (worker !== session || ticket !== renderVersion) return changed;
      await store.commit(item.id, id, existing?.envelope, envelope);
      changed = true;
    }
    await devicePlugin.autofillPending({ profile: item.id, token: change.token });
  }
  return changed;
}

/** Ends when the items of the vault that was just opened are on the page, also when another refresh overtakes this one. */
async function showItems() {
  const worker = session;
  while (worker && session === worker && !rowsRead) await refresh();
}

async function refresh(takeChanges = true) {
  const worker = session;
  const item = profile;
  if (!worker || !item) return;
  const ticket = ++renderVersion;
  // An old version could save a background picture. It stays in the vault.
  const stored = (await store.list(item.id)).filter(row => row.id !== coverId);
  if (session !== worker || ticket !== renderVersion) return;
  const { items, photo } = await worker.call('list', stored.map(({ id, envelope }) => ({ id, envelope })), avatarId, language());
  const next = [];
  for (const [at, row] of stored.entries()) {
    const { info, avatar, unreadable, place } = items[at];
    if (unreadable) next.push({ ...row, place, unreadable });
    else if (!avatar && (info || row.conflict)) next.push({ ...row, place, info });
  }
  if (session !== worker || ticket !== renderVersion) return;
  rows = next;
  rowsRead = true;
  searches.clear();
  renderRows();
  if (layout.wide()) {
    renderLaptopVault();
    renderLaptopFrame();
  }
  host.refreshed?.();
  if (photo !== currentPhoto || item.id !== photoProfile) {
    photoProfile = item.id;
    renderPhoto(photo);
    await savePreview(item.id, photo).catch(() => {});
    if (worker !== session || ticket !== renderVersion) return;
  }
  renderBackupReminder();
  if (recordViewRow) {
    const latest = rows.find(row => row.id === recordViewRow.id && row.info?.type === recordViewRow.info.type && !row.info.trashed && !row.conflict);
    if (!latest) navigation.previous();
    else if (!sameEnvelope(latest.envelope, recordViewRow.envelope) || folderName(latest) !== recordFolderName) await openRecordView(latest, false);
  }
  if (android) {
    await new Promise(resolve => setTimeout(resolve)); // The list shows first.
    const changed = takeChanges && await takeAutofillChanges(worker, item, ticket);
    if (worker !== session || ticket !== renderVersion) return;
    if (changed) {
      seenOutside = String(Date.now());
      try { localStorage.setItem(outsideKey, seenOutside); } catch { /* The other window shows it after its next unlock. */ }
      await refresh(false);
      void runSync();
      return;
    }
    const logins = await worker.call('autofill', rows.filter(row => row.info?.type === 'password' && !row.info.trashed && !row.conflict)
      .map(({ id, envelope }) => ({ id, envelope })));
    if (worker !== session || ticket !== renderVersion) return;
    const index = logins.map(record => ({ id: record.id, title: record.title,
      ...(record.username ? { login: record.username } : {}),
      ...(record.siteKey ? { siteKey: { rp: record.siteKey.rp, id: record.siteKey.id, createdAt: record.siteKey.createdAt } } : {}),
      pkg: record.androidPackage, signature: record.androidSigner, apps: linkedApps(record).map(({ pkg, signature }) => ({ pkg, signature })),
      hosts: [record.url, ...(record.websites ?? [])].map(safeWebsite)
        .filter(url => url?.protocol === 'https:' && !url.port).map(url => url.hostname) }));
    const records = logins.map(({ nativeKey, id, title, username, password, totp }) =>
      ({ ...(nativeKey ? { siteKey: nativeKey } : {}), id, title, username, password, totp }));
    await devicePlugin.autofillSuggestions({
      profile: item.id, account: currentScope(), earlier: Boolean(vaultSettings?.earlier), rows: index, records,
    }).catch(() => {});
    if (worker !== session || ticket !== renderVersion) return;
  }
  if (android) await completeSiteCredential(worker, item, ticket);
  if (android) void showAutofillChoices(worker, ticket).catch(() => message('error.generic'));
  queueDeviceBackup();
  void purgeExpiredTrash(worker, item);
}

async function purgeExpiredTrash(worker, item) {
  if (trashPurgeActive || session !== worker || profile?.id !== item.id) return;
  const now = Date.now();
  const legacy = findLegacyTrashRows(rows);
  const expired = findExpiredTrashRows(rows, now);
  if (!legacy.length && !expired.length) return;
  trashPurgeActive = true;
  let changed = false;
  try {
    for (const row of legacy) {
      if (session !== worker || profile?.id !== item.id) return;
      try {
        const original = await worker.call('open', row.id, row.envelope);
        if (!original || !original.trashed || original.trashedAt) continue;
        const envelope = await worker.call('seal', row.id, row.envelope.revision + 1, { ...original, trashedAt: now });
        await store.commit(item.id, row.id, row.envelope, envelope);
        changed = true;
      } catch {
        // Skip rows modified concurrently.
      }
    }
    for (const row of expired) {
      if (session !== worker || profile?.id !== item.id) return;
      try {
        const envelope = await worker.call('remove', row.id, row.envelope.revision + 1);
        await store.commit(item.id, row.id, row.envelope, envelope);
        changed = true;
      } catch {
        // Skip rows modified concurrently.
      }
    }
  } finally {
    trashPurgeActive = false;
  }
  if (changed && session === worker && profile?.id === item.id) {
    await refresh();
    void runSync();
  }
}

el('search').oninput = () => {
  const { value } = el('search');
  // The header of a laptop is on every page, and its search belongs to the list of all items.
  if (layout.wide() && value && (tab !== 'home' || notificationsOpen || (recordViewRow && !besideList()) || accountsPage || dialogs.some(dialog => dialog.open))) {
    if (!layout.closePages()) return;
    openTab('home');
    el('search').value = value;
    el('search').focus({ preventScroll: true });
  }
  renderRows();
};
el('category-all').onclick = () => setFilter('');
const collectionOptions = el('collection-options');
el('home-options').onclick = el('section-options').onclick = () => {
  // The columns of a laptop sort and select, so a folder has room for its own menu here.
  const opened = layout.wide() && folder && rows.find(row => row.id === folder);
  if (opened) return void showItem(opened);
  const sort = collectionSort();
  for (const mode of ['title', 'used']) {
    const control = el('collection-sort-' + mode);
    const active = sort.mode === mode;
    control.setAttribute('aria-pressed', String(active));
    const ascending = sort.direction === (mode === 'title' ? 1 : -1);
    control.querySelector('.sort-direction').textContent = active ? (ascending ? '↑' : '↓') : '';
  }
  collectionOptions.showModal();
};
for (const mode of ['title', 'used']) {
  el('collection-sort-' + mode).onclick = () => {
    collectionOptions.close();
    sortCollection(mode);
  };
}
function sortCollection(mode) {
  const current = collectionSort();
  collectionSorts.set(collectionSortKey(), { mode, direction: current.mode === mode ? -current.direction : 1 });
  renderRows();
}
el('collection-sync').onclick = () => {
  collectionOptions.close();
  if (!user || profile?.cloud !== connection?.identity(user)) {
    el('cloud').click();
    return;
  }
  void action(null, async () => {
    await runSync(true);
    if (session) message('sync.complete');
  });
};
el('collection-select').onclick = () => {
  collectionOptions.close();
  startSelecting();
  el('select-close').focus();
};
el('selection-all').onclick = () => {
  if (visibleRows.every(row => selectedRows.has(row.id))) selectedRows.clear();
  else for (const row of visibleRows) selectedRows.add(row.id);
  renderCollectionSelection(visibleRows);
};
el('selection-done').onclick = () => {
  stopSelecting();
  el(tab === 'home' ? 'home-options' : 'section-options').focus();
};
// The popup of the extension shows the items of the open website above the list.
holdToSelect(el('records').parentElement, 'button.record-open', control => {
  if (!selectsItems() || selecting || !visibleRows.some(row => row.id === control.dataset.recordId)) return false;
  startSelecting(control.dataset.recordId);
  return true;
});
el('select-close').onclick = () => {
  stopSelecting();
  el(tab === 'home' ? 'home-options' : 'section-options').focus();
};
el('select-all').onclick = () => {
  if (allSelected()) selectedRows.clear();
  else for (const row of visibleRows) selectedRows.add(row.id);
  for (const box of el('records').querySelectorAll('.record-check input')) box.checked = selectedRows.has(box.value);
  renderSelectBar();
};
el('select-share').onclick = () => {
  const targets = pickedRows();
  if (targets.length) void openShareDialog(targets[0], targets.slice(1));
};
/** What can be done with the selected items: the actions that the menu of one such item has. */
function selectActions(targets) {
  const run = (change, done) => () => void action(null, async () => {
    await change();
    if (session && done) message(done);
  });
  const each = act => run(async () => {
    const worker = session;
    stopSelecting();
    for (const { id } of targets) {
      const row = session === worker && rows.find(entry => entry.id === id && entry.info && !entry.conflict);
      if (row) await act(row);
    }
  });
  if (collection === 'trash') return [
    [['restore', 'item.restore', 'trash-off', run(() => updateSelectedRows(targets, { trashed: false, trashedAt: 0 }), 'collection.restored')]],
    [['purge', 'item.purge', 'trash-solid', trashSelected]],
  ];
  if (collection === 'folder' && !folder) return [[['trash', 'folder.delete', 'trash', trashSelected]]];
  if (collection === 'shared') {
    // Each needs items that all allow it, as in the menu of one item.
    const every = direction => targets.every(({ info }) => info.direction === direction && info.status === 'active');
    return [
      [every('incoming') && ['save', 'shared.saveToVault', 'download', each(saveIncomingShareToVault)],
        every('outgoing') && ['revoke', 'shared.revoke', 'shield', each(revokeSharedItemRow)]],
      [['trash', 'item.moveTrash', 'trash', trashSelected]],
    ];
  }
  const filed = targets.filter(row => row.info.folderId);
  return [
    [['move', 'item.move', 'move', moveSelected],
      filed.length > 0 && ['unfile', 'item.unfile', 'unfile', run(() => updateSelectedRows(filed, { folderId: '' }), 'collection.moved')]],
    [['trash', 'item.moveTrash', 'trash-solid', trashSelected]],
  ];
}
el('select-more').onclick = () => {
  const groups = selectActions(pickedRows()).map(actions => actions.filter(Boolean)).filter(actions => actions.length);
  el('select-menu').replaceChildren(...groups.map(actions => {
    const group = node('div', '', 'sheet-group');
    group.append(...actions.map(([name, label, icon, act]) => {
      const control = button('', () => { el('select-menu').close(); act(); }, 'sheet-action');
      control.id = 'select-' + name;
      const glyph = node('span', '', 'icon icon-' + icon);
      glyph.setAttribute('aria-hidden', 'true');
      control.append(glyph, node('span', t(label)));
      return control;
    }));
    return group;
  }));
  el('select-menu').showModal();
};
el('selection-move').onclick = moveSelected;
function moveSelected() {
  const targets = pickedRows();
  if (!targets.length) return;
  chooseFolder(undefined, folderId => void action(null, async () => {
    await updateSelectedRows(targets, { folderId });
    if (session) message('collection.moved');
  }, el('selection-move')));
}
el('selection-apply').onclick = () => {
  if (!selectedRows.size) return;
  const restoring = tab === 'browse' && collection === 'trash';
  if (restoring) {
    const targets = pickedRows();
    void action(null, async () => {
      await updateSelectedRows(targets, { trashed: false, trashedAt: 0 });
      if (session) message('collection.restored');
    }, el('selection-apply'));
    return;
  }
  trashSelected();
};
/** Asks first. What is already in Trash is deleted for good. */
function trashSelected() {
  const targets = pickedRows();
  if (!targets.length) return;
  removal = undefined;
  emptyTrashMode = false;
  bulkRemoval = targets;
  if (targets[0].info.trashed) askRemoval('remove.purgeTitle', 'item.purge', t('collection.purgePrompt', { count: number(targets.length) }));
  else askRemoval('remove.trashTitle', 'item.moveTrash', folderCountLabel(targets.length));
}

async function updateSelectedRows(targets, changes) {
  const worker = session;
  if (!worker) return;
  try {
    for (const target of targets) {
      if (session !== worker) return;
      const row = rows.find(entry => entry.id === target.id && entry.info && !entry.conflict);
      if (!row || Boolean(row.info.trashed) === changes.trashed) continue;
      await commitItemChange(row, changes);
      selectedRows.delete(row.id);
    }
    if (selectingItems()) selectedRows.clear();
    selecting = false;
  } finally {
    if (session === worker) {
      await refresh();
      void runSync();
    }
  }
}
function addItem() {
  if (tab === 'home' || folder || layout.wide()) el('create-item').showModal();
  else if (collection === 'document' && !folder) el('choose-document').showModal();
  else void openEditor();
}
el('add').onclick = el('empty-add').onclick = addItem;
for (const control of document.querySelectorAll('[data-create-item]')) {
  control.onclick = () => {
    el('create-item').close();
    if (control.dataset.createItem === 'document') el('choose-document').showModal();
    else void openEditor(undefined, control.dataset.createItem);
  };
}

for (const control of el('choose-document').querySelectorAll('[data-document-type]')) {
  control.onclick = () => {
    el('choose-document').close();
    void openEditor(undefined, 'document', control.dataset.documentType);
  };
}
const cardCopyLabels = {
  cardholder: ['card.copyHolder', 'person'],
  cardNumber: ['card.copyNumber', 'card-menu'],
  expiry: ['card.copyExpiry', 'expiration-menu'],
  cardCode: ['card.copyCode', 'cvv'],
  cardPin: ['card.copyPin', 'pin'],
  cardPostal: ['card.copyPostal', 'map-pin'],
};
const editorFields = {
  password: ['username', 'password', 'url', 'totp'],
  card: Object.keys(cardCopyLabels),
  contact: Object.keys(contactFields),
  document: ['documentKind', ...Object.keys(documentFields)],
};
for (const field of ['title', 'notes', ...new Set(Object.values(editorFields).flat())]) {
  const input = editor.elements.namedItem(field);
  if (input?.matches('input, textarea') && field !== 'totp') bindInputCopy(input);
}
const websiteInputs = el('editor-websites');
const addWebsite = el('editor-add-website');

let editorApps = [];
let autoWebsite = '';

function renderEditorApps() {
  el('editor-android-apps').replaceChildren(...editorApps.map(app => {
    const row = node('div', '', 'linked-app-card');
    row.append(appLabel(app), button('×', () => {
      editorApps = editorApps.filter(value => value.pkg !== app.pkg);
      renderEditorApps();
    }, 'plain'));
    row.lastChild.setAttribute('aria-label', t('editor.removeApp'));
    return row;
  }));
}

function appLabel(app, showPackage = false) {
  const label = node('span', '', 'editor-app-label');
  const icon = app.icon ? new Image() : node('span', '', 'icon icon-device');
  icon.classList.add('editor-app-icon');
  if (app.icon) {
    icon.alt = '';
    icon.src = app.icon;
  }
  const text = node('span', '', 'editor-app-text');
  const name = node('strong', app.label || t('editor.linkedApp'));
  name.dir = 'auto';
  text.append(name);
  if (showPackage) {
    const pkg = node('small', app.pkg);
    pkg.dir = 'ltr';
    text.append(pkg);
  }
  label.append(icon, text);
  return label;
}

const appPicker = el('editor-app-picker');
const appSearch = el('editor-app-search');
const appChoices = el('editor-app-choices');

const manualAppForm = el('editor-app-manual');

function linkPickerApp(app, trigger) {
  return action(manualAppForm, async () => {
    const worker = session;
    const currentApps = editorApps;
    if (currentApps.some(value => value.pkg === app.pkg)) throw new VaultUiError('editor.packageLinked');
    let signature = app.signature;
    if (!signature) {
      try {
        ({ signature } = await devicePlugin.autofillSigner({ pkg: app.pkg }));
      } catch {
        throw new VaultUiError('editor.packageUnavailable');
      }
      if (!signature) throw new VaultUiError('editor.packageUnavailable');
    }
    if (session !== worker || editorApps !== currentApps || !appPicker.open || !el('editor').open) return;
    if (editorApps.some(value => value.pkg === app.pkg)) return;
    editorApps.push({ ...app, signature });
    renderEditorApps();
    appPicker.close();
  }, trigger);
}

manualAppForm.onsubmit = event => {
  event.preventDefault();
  const pkg = manualAppForm.elements.pkg.value.trim();
  if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/i.test(pkg)) {
    manualAppForm.querySelector('.form-message').textContent = t('editor.packageInvalid');
    return;
  }
  void linkPickerApp({ pkg, label: pkg }, event.submitter);
};

appPicker.addEventListener('close', () => {
  if (appPicker.open) return;
  appSearch.oninput = null;
  appChoices.replaceChildren();
});
el('editor').addEventListener('close', () => {
  if (appPicker.open) appPicker.close();
});

el('editor-add-app').onclick = () => void action(editor, async () => {
  const worker = session;
  const currentApps = editorApps;
  const { apps } = await devicePlugin.installedAutofillApps();
  if (session !== worker || editorApps !== currentApps || !el('editor').open) return;

  const collator = new Intl.Collator(language(), { sensitivity: 'base', numeric: true });
  const available = apps.filter(app => !editorApps.some(value => value.pkg === app.pkg))
    .sort((first, second) => collator.compare(first.label, second.label) || collator.compare(first.pkg, second.pkg));
  const searchKey = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const options = available.map(app => {
    const choose = button('', event => void linkPickerApp(app, event.currentTarget), 'editor-app-choice');
    choose.append(appLabel(app, true));
    return { choose, key: searchKey([app.label, app.pkg].join(' ')) };
  });
  const empty = node('p', t(available.length ? 'editor.noAppMatches' : 'editor.noApps'), 'muted');
  empty.setAttribute('role', 'status');
  appChoices.replaceChildren(...options.map(option => option.choose), empty);
  manualAppForm.reset();
  appSearch.value = '';
  appSearch.oninput = () => {
    const query = searchKey(appSearch.value.trim());
    let found = false;
    for (const { choose, key } of options) {
      choose.hidden = !key.includes(query);
      found ||= !choose.hidden;
    }
    empty.hidden = found;
    appChoices.scrollTop = 0;
  };
  appSearch.oninput();
  appPicker.showModal();
}, el('editor-add-app'));

function refreshEditorIcon() {
  const title = editor.elements.title.value;
  const address = editor.elements.url.value;
  const url = safeWebsite(address)?.href || (androidIconPackage(address) && address)
    || recognizedSite(address) || recognizedSite(title);
  el('editor-site-icon').replaceChildren(...(url ? [itemIcon({ type: 'password', url, title })] : []));
}

editor.elements.title.addEventListener('input', () => {
  if (editor.elements.type.value !== 'password') return;
  const website = editor.elements.url;
  if (!website.value || website.value === autoWebsite) {
    autoWebsite = recognizedSite(editor.elements.title.value);
    website.value = autoWebsite;
  }
  refreshEditorIcon();
});
editor.elements.url.addEventListener('input', refreshEditorIcon);
editor.elements.url.addEventListener('change', () => {
  editor.elements.url.value = recognizedSite(editor.elements.url.value) || editor.elements.url.value;
});

function addWebsiteInput(value = '', focus = false) {
  const row = node('div', '', 'editor-website-row');
  const label = node('label');
  const input = node('input');
  input.name = 'extraWebsite';
  input.inputMode = 'url';
  input.maxLength = 2048;
  input.placeholder = 'https://';
  input.value = value;
  bindInputCopy(input);
  label.append(node('span', t('editor.extraWebsite')), input);
  const remove = button('×', () => {
    row.remove();
    addWebsite.disabled = false;
    addWebsite.focus();
  }, 'plain');
  remove.setAttribute('aria-label', t('editor.removeWebsite'));
  row.append(label, remove);
  websiteInputs.append(row);
  addWebsite.disabled = websiteInputs.childElementCount >= 6;
  if (focus) input.focus();
}
addWebsite.onclick = () => addWebsiteInput('', true);

const editorExtras = createEditorExtras({ el, node, button, t, language });
const cardReader = android && Capacitor.isNativePlatform() ? connectCardReader({
  device: devicePlugin, editor, dialog: el('editor'), control: el('editor-card-nfc'), label: el('editor-card-nfc-label'), t,
  active: () => Boolean(session) && navigation.topDialog() === el('editor'),
}) : null;

function renderEditorAttachmentsList(attachments = []) {
  const list = el('editor-attachments-list');
  const nodes = attachments.map(att => {
    const rowEl = node('div', '', 'tool-row');
    rowEl.append(node('span', `${att.name} (${Math.max(1, Math.round(att.size / 1024))} KB)`));
    return rowEl;
  });
  for (const file of pendingEditorFiles) {
    const rowEl = node('div', '', 'tool-row');
    rowEl.append(node('span', `${sanitizeAttachmentName(file.name)} (${Math.max(1, Math.round(file.size / 1024))} KB)`));
    const rm = button('×', () => {
      pendingEditorFiles = pendingEditorFiles.filter(f => f !== file);
      renderEditorAttachmentsList(draftItem?.attachments ?? []);
    }, 'plain');
    rowEl.append(rm);
    nodes.push(rowEl);
  }
  list.replaceChildren(...nodes);
}

const folderRows = () => rows.filter(row => row.info?.type === 'folder' && !row.info.trashed && !row.conflict)
  .sort((first, second) => first.info.title.localeCompare(second.info.title, language(), { numeric: true }));
const folderKey = title => title.normalize('NFKC').trim().toLowerCase();

/** Refuses a folder name that is empty or already in use. */
function checkFolderName(title, id) {
  if (!title.trim()) throw new VaultUiError('folder.nameMissing');
  if (folderRows().some(row => row.id !== id && folderKey(row.info.title) === folderKey(title))) throw new VaultUiError('folder.exists');
}

/** The one list to choose a folder. `choose` gets the id of the folder, or '' for none. */
function chooseFolder(current, choose) {
  const option = (icon, label, run, id) => {
    const control = button('', () => { el('folder-list').close(); run(); }, 'sheet-action');
    control.append(node('span', '', 'icon icon-' + icon), Object.assign(node('span', label), { dir: 'auto' }));
    if (id !== undefined && id === current) {
      control.setAttribute('aria-current', 'true');
      control.append(node('span', '', 'icon icon-check-line'));
    }
    return control;
  };
  el('folder-choices').replaceChildren(
    option('unfile', t('item.noFolder'), () => choose(''), ''),
    option('sidebar-add-folder', t('folder.create'), () => createFolder(choose)),
    ...folderRows().map(row => option('folder-filled', row.info.title, () => choose(row.id), row.id)),
  );
  el('folder-list').showModal();
  el('folder-choices').scrollTop = 0;
}

let folderCreated;
function createFolder(done) {
  folderCreated = done;
  el('folder-box-form').reset();
  el('folder-box-form').querySelector('.form-message').textContent = '';
  el('folder-box').showModal();
  el('folder-box-form').elements.title.focus();
}
el('folder-box').addEventListener('close', () => {
  if (el('folder-box').open) return;
  folderCreated = undefined;
  el('folder-box-form').reset();
});
el('folder-box-form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    const worker = session;
    const item = profile;
    const done = folderCreated;
    const title = el('folder-box-form').elements.title.value.trim();
    if (!worker || !done) return;
    checkFolderName(title);
    const id = await worker.call('id');
    const envelope = await worker.call('seal', id, 1, { type: 'folder', title, modifiedAt: Date.now() });
    if (session !== worker) return;
    await store.commit(item.id, id, undefined, envelope);
    if (session !== worker) return;
    await refresh();
    if (session !== worker) return;
    el('folder-box').close();
    done(id);
    void runSync();
  });
};

function fillFolderField(value) {
  const select = editor.elements.folderId;
  select.replaceChildren(new Option(t('item.noFolder'), ''), ...folderRows().map(row => new Option(row.info.title, row.id)));
  select.value = value;
  if (select.selectedIndex < 0) select.value = ''; // The folder is in Trash.
}
el('item-folder-open').onclick = () => chooseFolder(editor.elements.folderId.value, fillFolderField);

async function openEditor(row, requestedType, documentKind = 'other') {
  hideRecordCode?.();
  const worker = session;
  if (!worker) return;
  try {
    const account = row && await worker.call('open', row.id, row.envelope);
    if (session !== worker || el('editor').open) return;
    draft = row;
    draftItem = account;
    pendingEditorFiles = [];
    editor.reset();
    el('editor-document-details').open = false;
    editorApps = [...linkedApps(account)];
    autoWebsite = '';
    renderEditorApps();
    websiteInputs.replaceChildren();
    addWebsite.disabled = false;
    for (const website of account?.websites ?? []) addWebsiteInput(website);
    editor.elements.type.value = account?.type ?? requestedType ?? (tab === 'browse' && !['trash', 'shared', 'passkey'].includes(collection) && !folder ? collection : 'password');
    fillFolderField(account?.folderId ?? folder);
    editor.elements.documentKind.value = account?.documentKind ?? documentKind;
    if (editor.elements.reminderDaysBefore) {
      editor.elements.reminderDaysBefore.value = String(normalizeReminderDays(account?.reminderDaysBefore));
    }
    const cardStatus = el('editor-card-check-status');
    if (cardStatus) { cardStatus.textContent = ''; cardStatus.hidden = true; }
    setEditorPasswordVisibility(false);
    editor.querySelector('.form-message').textContent = '';
    if (account) {
      for (const key of ['title', 'notes', ...(editorFields[account.type] ?? [])]) editor.elements[key].value = account[key] ?? '';
    }
    if (editor.elements.type.value === 'contact') {
      const country = account?.country ?? '';
      editor.elements.country.replaceChildren(new Option(t('contact.chooseCountry'), ''),
        ...contactCountryOptions(language(), country).map(([value, label]) => new Option(label, value)));
      editor.elements.country.value = country;
    }
    editorExtras.load(account);
    renderEditorAttachmentsList(account?.attachments ?? []);
    el('editor-totp-section').hidden = !authenticatorEnabled() || !editor.elements.totp.value;
    renderEditorFields();
    refreshEditorIcon();
    el('editor').showModal();
    el('editor').scrollTop = 0;
    if (editor.elements.type.value === 'card') queueMicrotask(() => cardReader?.open());
  } catch (error) {
    if (session === worker) message(errorKey(error));
  }
}

function setEditorPasswordVisibility(visible) {
  const toggle = el('editor-reveal');
  editor.elements.password.type = visible ? 'text' : 'password';
  toggle.dataset.i18nLabel = visible ? 'action.hide' : 'action.show';
  toggle.setAttribute('aria-label', t(toggle.dataset.i18nLabel));
  toggle.setAttribute('aria-pressed', String(visible));
}
el('editor-reveal').onclick = () => setEditorPasswordVisibility(editor.elements.password.type === 'password');

el('generate').onclick = () => passwordGenerator.open(value => {
  if (el('editor').open) editor.elements.password.value = value;
});

editor.onsubmit = event => {
  event.preventDefault();
  const original = draft;
  const previous = draftItem;
  void action(editor, async () => {
    const worker = session;
    const item = profile;
    const id = original?.id ?? await worker.call('id');
    const data = new FormData(editor);
    const type = editor.elements.type.value;
    const fields = editorFields[type] ?? [];
    const account = Object.fromEntries(['title', 'notes', ...fields].map(key => [key, data.get(key) ?? '']));
    Object.assign(account, { type, favorite: Boolean(previous?.favorite),
      folderId: type === 'folder' ? '' : editor.elements.folderId.value, modifiedAt: Date.now() });
    if (type === 'document') {
      account.reminderDaysBefore = normalizeReminderDays(editor.elements.reminderDaysBefore?.value);
      account.reminderDate = editorExtras.reminderDate;
    }
    if (type !== 'folder') {
      account.customFields = editorExtras.readFields();
      account.attachments = previous?.attachments ?? [];
      account.sharedWith = previous?.sharedWith ?? [];
    }
    if (type === 'password') {
      if (!authenticatorEnabled()) account.totp = previous?.totp ?? '';
      else {
        account.totp = account.totp.trim();
        if (account.totp && account.totp !== previous?.totp) {
          try { parseTotp(account.totp); }
          catch { throw new VaultUiError('authenticator.invalidKey'); }
        }
      }
      if (previous?.siteKey) account.siteKey = previous.siteKey;
      account.url = recognizedSite(account.url) || account.url;
      account.androidApps = android ? editorApps : linkedApps(previous);
      account.androidPackage = account.androidApps[0]?.pkg ?? '';
      account.androidSigner = account.androidApps[0]?.signature ?? '';
      const websites = data.getAll('extraWebsite').map(value => recognizedSite(value) || value.trim()).filter(Boolean);
      if (websites.some(value => !safeWebsite(value))) throw new VaultUiError('editor.invalidWebsite');
      account.websites = [...new Set(websites.map(value => safeWebsite(value).href))]
        .filter(value => value !== safeWebsite(account.url)?.href);
      const passwordChanged = Boolean(previous && previous.password !== account.password);
      const editorEmail = user?.email || '';
      account.passwordChangedAt = !previous
        ? (account.password ? Date.now() : 0)
        : passwordChanged ? Date.now() : previous.passwordChangedAt;
      account.lastUpdatedByEmail = passwordChanged ? editorEmail : (previous?.lastUpdatedByEmail || editorEmail);
      account.passwordHistory = previous
        ? appendPasswordHistory(previous.password, previous.passwordHistory, account.password, previous.passwordChangedAt || previous.modifiedAt || Date.now(), editorEmail)
        : [];
      if (passwordChanged) breachedAccounts.delete(id);
    }
    account.title = account.title.trim();
    if (!account.title) throw new VaultUiError(type === 'folder' ? 'folder.nameMissing' : 'error.nameRequired');
    if (type === 'folder' && account.title !== previous?.title) checkFolderName(account.title, id);
    account.categories = previous?.categories ?? [];
    let currentAccount = account;
    let currentEnvelope = await worker.call('seal', id, (original?.envelope.revision ?? 0) + 1, currentAccount);
    if (session !== worker) return;
    await store.commit(item.id, id, original?.envelope, currentEnvelope);
    if (session !== worker) return;
    const filesToAttach = [...pendingEditorFiles];
    pendingEditorFiles = [];
    for (const file of filesToAttach) {
      if (session !== worker) break;
      const result = await attachFileToVaultRecord(worker, item, { id, envelope: currentEnvelope }, currentAccount, file);
      currentAccount = result.account;
      currentEnvelope = result.envelope;
    }
    if (session !== worker) return;
    noteItemUse(id);
    el('editor').close();
    // The generator stays open below an editor it opened, so Back returns to it. Saving finishes both.
    if (el('tool-generator').open) el('tool-generator').close();
    message('account.saved');
    await refresh();
    void runSync();
  });
};

/** The one question before something goes to Trash or is deleted for good. */
function askRemoval(title, confirm, caption) {
  for (const [id, key] of [['remove-title', title], ['remove-confirm', confirm]]) {
    el(id).dataset.i18n = key;
    el(id).textContent = t(key);
  }
  el('remove-caption').textContent = caption;
  el('remove').showModal();
}

function confirmRemove(row) {
  bulkRemoval = undefined;
  emptyTrashMode = false;
  removal = row;
  if (row.info.trashed) askRemoval('remove.purgeTitle', 'item.purge', t('item.purgePrompt', { title: row.info.title }));
  else askRemoval('remove.trashTitle', 'item.moveTrash', `${folderCountLabel(1)} · ${row.info.title}`);
}

el('trash-empty-btn').onclick = () => {
  if (!session || collection !== 'trash') return;
  el('collection-options').close();
  emptyTrashMode = true;
  bulkRemoval = undefined;
  removal = undefined;
  askRemoval('remove.emptyTitle', 'trash.emptyAll', t('trash.emptyPrompt'));
};

/** Deletes items for good, each with its files. */
async function purgeRows(targets) {
  const worker = session;
  const item = profile;
  for (const row of targets) {
    for (const part of [...rows.filter(entry => entry.info?.type === 'attachmentChunk' && entry.info.parentId === row.id), row]) {
      if (session !== worker) return;
      const envelope = await worker.call('remove', part.id, part.envelope.revision + 1);
      if (session !== worker) return;
      await store.commit(item.id, part.id, part.envelope, envelope);
    }
  }
}

el('remove-form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    const worker = session;
    if (bulkRemoval) {
      const targets = bulkRemoval;
      const purging = Boolean(targets[0].info.trashed);
      if (purging) {
        const ids = new Set(targets.map(row => row.id));
        await purgeRows(rows.filter(row => ids.has(row.id) && row.info?.trashed && !row.conflict));
        if (session !== worker) return;
        stopSelecting();
        await refresh();
        void runSync();
      } else await updateSelectedRows(targets, { trashed: true, trashedAt: Date.now() });
      if (session !== worker) return;
      bulkRemoval = undefined;
      el('remove').close();
      message(purging ? 'collection.purged' : 'collection.trashed');
      return;
    }
    if (emptyTrashMode) {
      await purgeRows(rows.filter(row => row.info?.trashed && !row.conflict));
      if (session !== worker) return;
      emptyTrashMode = false;
      el('remove').close();
      message('trash.emptied');
      await refresh();
      void runSync();
      return;
    }
    const row = removal;
    if (!row) return;
    if (!row.info.trashed) {
      await changeItem(row, { trashed: true, trashedAt: Date.now() });
      if (session === worker) {
        el('remove').close();
        message('item.trashed');
      }
      return;
    }
    await purgeRows([row]);
    if (session !== worker) return;
    el('remove').close();
    message('item.purged');
    await refresh();
    void runSync();
  });
};

function clearClipboardTracking() {
  clearTimeout(copyTimer);
  clipboard?.tag.fill(0);
  clipboard = undefined;
}

async function clipboardTag(key, value) {
  const bytes = encoder.encode(value);
  try {
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
  } finally {
    bytes.fill(0);
  }
}

async function clearClipboard() {
  if (android || desktop) {
    await (android ? devicePlugin.clearClipboard() : invoke('clear_clipboard')).catch(() => {});
    return;
  }
  const copied = clipboard;
  if (!copied || copied.clearing) return;
  copied.expiry = 0;
  copied.clearing = true;
  try {
    const current = await clipboardTag(copied.key, await navigator.clipboard.readText());
    const matches = current.every((value, index) => value === copied.tag[index]);
    current.fill(0);
    if (clipboard !== copied) return;
    if (matches) await navigator.clipboard.writeText('');
    if (clipboard === copied) clearClipboardTracking();
  } catch {
    // Browsers may deny clipboard reads in the background. Retry on focus.
  } finally {
    copied.clearing = false;
  }
}
window.addEventListener('focus', () => {
  if (clipboard && Date.now() >= clipboard.expiry) void clearClipboard();
});

function bindCopy(target, handler) {
  target.dataset.i18nDescription = 'clipboard.hold';
  pressToCopy(target, t('clipboard.hold'), handler);
}

/** Ctrl+C copies the whole field while nothing in it is marked. */
function bindInputCopy(input) {
  keysToCopy(input, () => {
    if (session && input.value) void copySecret(session, Promise.resolve(input.value), 'item.copied');
  }, () => input.selectionStart === input.selectionEnd);
}

function bindFieldCopy(target, row, field, index) {
  bindCopy(target, () => void copyField(row, field, index, () => target.isConnected && !target.closest('[hidden]')));
}

function fieldReveal(value, row, field, mask, active, updateIcon, read = worker => worker.call('field', row.id, row.envelope, field)) {
  let visible = false;
  const reveal = button('', async () => {
    const worker = session;
    if (!worker || reveal.disabled) return;
    if (visible) {
      value.textContent = mask;
    } else {
      reveal.disabled = true;
      try {
        const text = await read(worker);
        if (session !== worker || !active() || !text) return;
        value.textContent = text;
      } catch (error) {
        if (session === worker && active()) message(errorKey(error));
        return;
      } finally {
        reveal.disabled = false;
      }
    }
    visible = !visible;
    const label = t(visible ? 'action.hide' : 'action.show');
    reveal.setAttribute('aria-label', label);
    if (updateIcon) updateIcon(visible);
    else reveal.textContent = label;
  }, 'field-reveal');
  reveal.setAttribute('aria-label', t('action.show'));
  return reveal;
}

async function authenticatedTotp(worker, active) {
  if (!active()) throw new VaultUiError('error.locked');
  if (!requireTotpVerification()) return;
  if (totpRequest) throw new VaultUiError('totp.verificationFailed');
  const controller = new AbortController();
  totpRequest = controller;
  try {
    await untilStopped(controller.signal, verifyVaultDevice(profile?.passkey, controller.signal));
    if (document.hidden && !controller.signal.aborted) {
      await new Promise(resolve => {
        const timeout = setTimeout(done, 2000);
        function done() {
          clearTimeout(timeout);
          document.removeEventListener('visibilitychange', done);
          controller.signal.removeEventListener('abort', done);
          resolve();
        }
        document.addEventListener('visibilitychange', done);
        controller.signal.addEventListener('abort', done, { once: true });
      });
    }
    if (session !== worker || controller.signal.aborted || !active()) throw new VaultUiError('error.locked');
  } catch (error) {
    if (error instanceof VaultUiError && error.key !== 'passkey.failed') throw error;
    throw new VaultUiError('totp.verificationFailed');
  } finally {
    if (totpRequest === controller) totpRequest = undefined;
  }
}

async function readTotp(worker, row, now = Date.now()) {
  const code = await worker.call('totp', row.id, row.envelope, now)
    .catch(() => { throw new VaultUiError('totp.invalid'); });
  if (!code) throw new VaultUiError('totp.invalid');
  return code;
}

function renderTotp(card, value, row, active) {
  const worker = session;
  const countdown = node('small', '', 'totp-countdown');
  let request = 0, timer, expires = 0;
  const current = () => session === worker && active();
  const hide = (background = false) => {
    // Native consent can temporarily hide the WebView while a request is pending.
    if (background && !expires && totpRequest) return;
    ++request;
    clearTimeout(timer);
    expires = 0;
    value.textContent = '••••••';
    countdown.textContent = '';
    countdown.hidden = true;
    reveal.textContent = t('action.show');
    reveal.disabled = false;
    reveal.setAttribute('aria-expanded', 'false');
  };
  const reveal = button(t('action.show'), async () => {
    if (expires) return hide();
    const ticket = ++request;
    reveal.disabled = true;
    const valid = () => request === ticket && current();
    try {
      await authenticatedTotp(worker, valid);
      if (!valid()) return;
      const periodMs = await worker.call('totpPeriod', row.id, row.envelope);
      if (!valid()) return;
      expires = Date.now() + verificationPeriod;
      let period;
      async function refreshCode() {
        if (!valid() || Date.now() >= expires) {
          if (request === ticket) hide();
          return;
        }
        const now = Date.now();
        const nextPeriod = Math.floor(now / periodMs);
        try {
          if (period !== nextPeriod) {
            const code = await readTotp(worker, row, now);
            if (!valid() || Date.now() >= expires) {
              if (request === ticket) hide();
              return;
            }
            if (nextPeriod !== Math.floor(Date.now() / periodMs)) {
              timer = setTimeout(refreshCode, 0);
              return;
            }
            value.textContent = code;
            period = nextPeriod;
          }
          countdown.textContent = t('totp.remaining', { count: number(Math.ceil((periodMs - now % periodMs) / 1000)) });
          countdown.hidden = false;
          reveal.textContent = t('action.hide');
          reveal.setAttribute('aria-expanded', 'true');
          reveal.disabled = false;
          timer = setTimeout(refreshCode, Math.min(1000 - now % 1000, expires - Date.now()));
        } catch (error) {
          if (valid()) {
            hide();
            message(errorKey(error, 'totp.invalid'));
          }
        }
      }
      await refreshCode();
    } catch (error) {
      if (valid()) message(errorKey(error, 'passkey.failed'));
    } finally {
      if (request === ticket) reveal.disabled = false;
    }
  }, 'field-reveal');
  card.append(reveal, countdown);
  card.classList.add('totp-field');
  value.dir = 'ltr';
  value.classList.add('totp-value');
  hide();
  bindCopy(card, () => {
    if (!current()) return;
    const valid = () => current() && card.isConnected;
    const secret = authenticatedTotp(worker, valid).then(() => readTotp(worker, row)).then(code => {
      if (!valid()) throw new VaultUiError('error.locked');
      return code;
    });
    void copySecret(worker, secret, 'item.copied', valid);
  });
  return hide;
}

function copyField(row, field, index, active) {
  if (!session) return;
  if (!android && !desktop && !navigator.clipboard) return message('clipboard.unavailable');
  const worker = session;
  const secret = worker.call('field', row.id, row.envelope, field, index).then(value => {
    if (session !== worker) throw new VaultUiError('error.locked');
    if (!value || (field === 'notes' && !value.trim())) {
      const key = field === 'notes' ? 'clipboard.emptyNote'
        : editorFields.card.includes(field) ? 'clipboard.emptyField'
          : ['username', 'fullName'].includes(field) ? 'clipboard.emptyText' : 'error.passwordUnavailable';
      throw new VaultUiError(key);
    }
    return value;
  });
  return copySecret(worker, secret, field === 'password' ? 'clipboard.copied' : 'item.copied', active).then(copied => {
    if (copied && session === worker) noteItemUse(row.id);
    return copied;
  });
}

async function copySecret(worker, secret, success = 'clipboard.copied', active = () => true) {
  const guarded = secret.then(value => {
    if (session !== worker || !active() || !value) throw new VaultUiError('error.locked');
    return value;
  });
  guarded.catch(() => {});
  if (!android && !desktop && !navigator.clipboard) return message('clipboard.unavailable');
  try {
    if (android || desktop) {
      const value = await guarded;
      const options = { value, seconds: copyMs() / 1000 };
      await (android ? devicePlugin.copySecret(options) : invoke('copy_secret', options));
    } else {
      const tag = guarded.then(async value => {
        const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        return { key, tag: await clipboardTag(key, value), expiry: Date.now() + copyMs() };
      });
      tag.catch(() => {});
      try {
        if (typeof ClipboardItem === 'function' && navigator.clipboard.write) {
          await navigator.clipboard.write([new ClipboardItem({
            'text/plain': guarded.then(value => new Blob([value], { type: 'text/plain' })),
          })]);
        } else {
          await navigator.clipboard.writeText(await guarded);
        }
      } catch (error) {
        // ClipboardItem may report a generic write error when device verification is denied.
        void tag.then(entry => entry.tag.fill(0), () => {});
        await guarded;
        throw error;
      }
      const revision = ++browserCopyRevision;
      const copied = await tag;
      if (browserCopyRevision !== revision) {
        copied.tag.fill(0);
        return;
      }
      clearClipboardTracking();
      clipboard = copied;
      copyTimer = setTimeout(clearClipboard, Math.max(0, copied.expiry - Date.now()));
      navigator.vibrate?.(15);
    }
    if (session !== worker || !active()) {
      await clearClipboard();
      return;
    }
    message(success);
    return true;
  } catch (error) {
    const key = errorKey(error, 'error.copy');
    if (session === worker && active() && key !== 'error.locked') message(key);
  }
}

let mergeImport = false;
function openImport(merge) {
  const form = el('restore-form');
  form.reset();
  mergeImport = merge;
  const heading = el('restore-title');
  const description = el('restore-description');
  heading.dataset.i18n = merge ? 'settings.import' : 'backup.importTitle';
  description.dataset.i18n = merge ? 'settings.importHelp' : 'backup.importDescription';
  heading.textContent = t(heading.dataset.i18n);
  description.textContent = t(description.dataset.i18n);
  el('restore').showModal();
}
el('import').onclick = () => openImport(false);
el('restore').addEventListener('close', () => el('restore-form').reset());
el('restore-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const owner = requireAccess();
    const input = form.elements.password;
    const password = encoder.encode(input.value);
    input.value = '';
    const target = mergeImport ? profile : undefined;
    const worker = mergeImport ? session : new CryptoSession();
    const ticket = generation;
    try {
      if (!worker) throw new VaultUiError('error.locked');
      const file = form.elements.backup.files?.[0];
      if (!file) throw new VaultUiError('error.invalidBackup');
      if (file.size > 128 * 1024 * 1024) throw new VaultUiError('error.backupTooLarge');
      const json = await file.text();
      if (ticket !== generation) return;
      if (target) {
        const records = await worker.call('importItems', password, json);
        if (ticket !== generation || profile?.id !== target.id) return;
        const vaultStore = await ensureStore();
        if (ticket !== generation || profile?.id !== target.id) return;
        if (records.length) await vaultStore.append(target.id, records);
        if (ticket !== generation) return;
        el('restore').close();
        await refresh();
        message('settings.itemsImported');
        void runSync();
        return;
      }
      const { header, records } = await worker.call('restore', password, json);
      if (ticket !== generation) return;
      const vaultStore = await ensureStore();
      if (ticket !== generation) return;
      const item = { id: crypto.randomUUID(), header, created: Date.now(), owner, settings: {} };
      await vaultStore.install(item, records);
      if (ticket !== generation) return;
      el('restore').close();
      await reloadProfiles();
      lastActivity = 0;
      activate(worker, item);
      await showItems();
      message('backup.restored');
    } finally {
      if (password.byteLength) password.fill(0);
      if (!target && session !== worker) void worker?.close();
    }
  });
};

const exportBackup = () => void action(null, async () => {
  const worker = session;
  const all = await store.list(profile.id);
  const json = await exportEncryptedSnapshot(worker, all);
  if (session !== worker) return;
  const name = `hirz-${new Date().toISOString().slice(0, 10)}.json`;
  if (desktop) {
    const result = await invoke('save_backup', { name, encrypted: json }).catch(error => {
      throw typeof error === 'string' && (error.startsWith('backup.') || error.startsWith('error.'))
        ? new VaultUiError(error)
        : new VaultUiError('backup.deviceFailed');
    });
    if (result?.canceled || session !== worker) return;
  } else if (android) {
    const { saved } = await devicePlugin.saveBackup({ name, encrypted: json });
    if (!saved || session !== worker) return;
  } else {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const link = node('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const now = Date.now();
  const updated = await store.updateProfile(profile.id, () => ({ lastBackupAt: now }));
  if (session === worker) {
    profile = { ...profile, lastBackupAt: updated.lastBackupAt };
    profiles = profiles.map(item => item.id === profile.id ? { ...item, lastBackupAt: updated.lastBackupAt } : item);
    renderBackupSettings();
    renderBackupReminder();
  }
  message('backup.exported');
}, el('settings-export'));

for (const dialog of dialogs) {
  for (const close of dialog.querySelectorAll('[data-close]')) close.onclick = navigation.back;
  if (dialog.classList.contains('vault-menu') || dialog.id === 'session-sheet') {
    const outside = event => {
      const bounds = dialog.getBoundingClientRect();
      return event.target === dialog && (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom);
    };
    let pressedBackdrop = false;
    dialog.addEventListener('pointerdown', event => { pressedBackdrop = outside(event); });
    dialog.addEventListener('click', event => {
      if (pressedBackdrop && outside(event)) dialog.close();
      pressedBackdrop = false;
    });
  }
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (notice.parentElement === dialog) message();
    dialog.querySelector('form')?.reset();
    const dialogMessage = dialog.querySelector('.form-message');
    if (dialogMessage) dialogMessage.textContent = '';
    if (dialog.id === 'editor') draft = undefined;
    if (dialog.id === 'manage-access') el('access-list').replaceChildren();
    if (dialog.id === 'cloud-vaults') showCloudVaults('');
    if (dialog.id === 'finish-deletion') {
      unfinishedDeletion = undefined;
      el('finish-deletion-vault').textContent = '';
    }
    if (dialog.id === 'remove-access') {
      accessRemoval = undefined;
      el('remove-access-email').textContent = '';
    }
    if (dialog.id === 'remove') {
      removal = undefined;
      bulkRemoval = undefined;
      emptyTrashMode = false;
      el('remove-caption').textContent = '';
    }
    if (dialog.id === 'import-passwords-dialog') {
      ++importFileRequest;
      resetEncryptedImport();
      clearParsedImports(pendingImportEntries);
      el('import-passwords-file').value = '';
      el('import-preview-list').replaceChildren();
      el('import-preview').hidden = true;
      el('import-confirm-btn').hidden = true;
      el('import-summary').textContent = '';
    }
    if (dialog.id === 'breach-scanner') {
      el('breach-results').replaceChildren();
      el('breach-status').textContent = '';
    }
    if (dialog.id === 'verify-backup-dialog') {
      el('verify-backup-result').textContent = '';
      el('verify-backup-result').classList.remove('verify-ok');
    }
    if (dialog.id === 'compare') {
      el('comparison').replaceChildren();
      draft = undefined;
    }
  });
}

async function review(row) {
  const worker = session;
  const form = el('compare-form');
  try {
    const local = await worker.call('open', row.id, row.envelope);
    const remote = await worker.call('open', row.id, row.conflict.envelope);
    if (session !== worker || el('compare').open) return;
    draft = row;
    const panels = [
      [t('conflict.local'), local, row.envelope.revision, null],
      [t('conflict.cloud'), remote, row.conflict.envelope.revision, row.conflict.updatedAt],
    ].map(([label, item, revision, time]) => {
      const panel = node('details', '', 'comparison');
      panel.open = true;
      panel.append(node('summary', t('conflict.revision', { label, revision: number(revision) })));
      if (time) panel.append(node('p', new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' })
        .format(new Date(time.seconds * 1000)), 'muted'));
      if (!item) {
        panel.append(node('p', t('conflict.deleted')));
        return panel;
      }
      const fields = node('dl');
      const fieldsToCompare = [[t('field.name'), item.title], [t('item.type'), t(`item.${item.type}`)],
        [t('field.username'), item.username], [t('field.website'), item.url], [t('editor.extraWebsite'), item.websites.join('\n')], [t('card.holder'), item.cardholder],
        [t('card.expiry'), item.expiry], [t('field.categories'), item.categories.join(categorySeparator())],
        [t('card.postal'), item.cardPostal],
        ...Object.entries(contactFields).map(([key, label]) => [t(label), item[key]]),
        [t('document.choose'), item.type === 'document' ? t('document.' + item.documentKind) : ''],
        [t('document.issuer'), item.issuingAuthority], [t('card.expiry'), item.documentExpiry],
        [t('field.notes'), item.notes], [t('item.folder'), rows.find(row => row.id === item.folderId)?.info?.title],
        [t('browse.trash'), t(item.trashed ? 'workspace.yes' : 'workspace.no')]];
      for (const [key, val] of fieldsToCompare) {
        if (!val) continue;
        const value = node('dd', val);
        bindCopy(value, () => {
          if (session === worker && el('compare').open) void copySecret(worker, Promise.resolve(value.textContent));
        });
        fields.append(node('dt', key), value);
      }
      for (const [key, value] of [['field.password', item.password], ['card.number', item.cardNumber], ['card.code', item.cardCode], ['card.pin', item.cardPin], ['document.number', item.documentNumber]]) {
        if (!value) continue;
        const secret = node('details');
        secret.append(node('summary', t(key === 'field.password' ? 'conflict.showPassword' : 'action.show')));
        const text = node('dd');
        secret.addEventListener('toggle', () => { text.textContent = secret.open ? value : ''; });
        bindCopy(text, () => {
          if (session === worker && secret.open && el('compare').open) void copySecret(worker, Promise.resolve(text.textContent));
        });
        secret.append(text);
        fields.append(node('dt', t(key)), secret);
      }
      panel.append(fields);
      return panel;
    });
    form.querySelector('.form-message').textContent = '';
    el('comparison').replaceChildren(...panels);
    el('compare').showModal();
  } catch (error) {
    if (session === worker) message(errorKey(error, 'error.readConflict'));
  }
}

el('compare-form').onsubmit = event => {
  event.preventDefault();
  const useLocal = event.submitter?.value === 'local';
  const row = draft;
  void action(event.currentTarget, async () => {
    const worker = session;
    const item = profile;
    let envelope = row.conflict.envelope;
    if (useLocal) {
      const local = await worker.call('open', row.id, row.envelope);
      envelope = local
        ? await worker.call('seal', row.id, envelope.revision + 1, local)
        : await worker.call('remove', row.id, envelope.revision + 1);
    }
    if (session !== worker) return;
    await store.commit(item.id, row.id, row.envelope, envelope, row.conflict);
    if (session !== worker) return;
    el('compare').close();
    await refresh();
    message('conflict.resolved');
    void runSync();
  }, event.submitter);
};

/** A large file takes minutes, so the page says that something happens and how much is left. */
function renderSyncProgress() {
  const running = Boolean(syncTask && syncTask.worker === session);
  el('sync-progress').hidden = !running;
  el('sync-running').textContent = running ? t('sync.running') : '';
  el('sync-left').textContent = running && syncTask.left ? t('sync.left', { count: syncTask.left }) : '';
}

function renderCloud() {
  const region = el('sync-actions');
  region.replaceChildren();
  renderSyncProgress();
  el('sync-replace-confirm').hidden = true;
  el('sync-help').hidden = !user;
  if (!connection) {
    el('sync-status').textContent = t(firebaseOptions ? 'access.checking' : 'sync.localOnly'); // It is still starting.
    return;
  }
  if (authUser && !user) {
    el('sync-status').textContent = t(accessPending ? 'access.checking' : 'access.pending');
    if (!accessPending) region.append(button(t('access.check'), () => void checkAccess(authUser), 'main-button'));
    region.append(button(t('sync.signOut'), signOutAccount, 'side-button'));
    return;
  }
  if (!user) {
    el('sync-status').textContent = t('access.description');
    region.append(button(t('sync.signIn'), openSignIn, 'main-button'));
    return;
  }
  const matching = profile && profile.cloud === connection.identity(user);
  el('sync-status').textContent = `${user.email ?? ''} · ${t(matching ? 'sync.linked' : 'sync.signedIn')}`;
  if (matching) region.append(button(t('sync.now'), () => void syncFromDialog(), 'main-button'));
  else if (profile && !profile.cloud) {
    region.append(button(t('sync.link'), event => void attach(event.currentTarget), 'main-button'));
    if (cloudRepair?.ticket === generation && cloudRepair.account === user && cloudRepair.id === profile.id) {
      region.append(button(t('sync.replaceBroken'), () => {
        if (cloudLinkActive) return;
        el('sync-replace-confirm').hidden = false;
        el('sync-replace-cancel').focus();
      }, 'danger'));
    }
  }
  else if (!profile) region.append(button(t('sync.download'), () => void downloadVault(), 'main-button'));
  region.append(button(t('sync.signOut'), signOutAccount, 'side-button'));
}

async function signOutAccount() {
  const trigger = el('profile-logout');
  if (!authUser || trigger.disabled) return;
  trigger.disabled = true;
  const account = authUser;
  ++accessCheck;
  cachedApproval(account, false);
  lock();
  try {
    await withAccountsLock(() => endAccountSession(account.uid, 'accounts.logOutUnsure'));
    cachedApproval(account, false);
    openSignInAfterLogOut();
  } catch (error) {
    message(errorKey(error), 15_000);
    trigger.disabled = false;
  }
}

/**
 * Ends the saved session of an account. It counts as logged out only when the session is really gone from this
 * device. Otherwise this fails with `unsure`, and the account stays in the list as it was.
 */
async function endAccountSession(uid, unsure) {
  const own = uid === (currentAccount() ?? authUser)?.uid;
  const scope = own ? currentScope() : accountScope(uid);
  await endBackgroundSync(uid).catch(() => { throw new VaultUiError(unsure); });
  if (own && connection) {
    // On slow storage this can fail, or leave the session behind. What counts is the check below.
    await connection.signOut().catch(() => {});
    if (authUser) updateAuth(null, false);
  }
  if (!await endSession(firebaseOptions.apiKey, scope)) throw new VaultUiError(unsure);
  markLoggedOut(uid);
}

/** The sign-in page follows every log out of the account in use. Its Back only shows while an account is signed in. */
const openSignInAfterLogOut = () => navigation.leave(() => location.replace(new URL('../../auth.html', import.meta.url)));

/** Removes an account that the server clearly refused, unless this device holds a vault of it. Tells whether it did. */
async function dropRefused(uid) {
  return withAccountsLock(async () => {
    const account = savedAccount(uid);
    if (!account || account.deleting || (await accountVaults(uid)).length) return false;
    if (!account.out) await endAccountSession(uid, 'accounts.removeUnsure');
    if (android) await devicePlugin.forgetAutofillAccount({ account: accountScope(uid) }).catch(() => {});
    forgetAccount(uid);
    return true;
  });
}

/** Whether the server clearly refuses a saved account. No session, no connection or an error is no answer. */
async function isRefused(account) {
  if (account.out) return Boolean(account.refused);
  if (!navigator.onLine) return false;
  const { firebaseConnection } = await import('./sync/firebase.js');
  const other = firebaseConnection(firebaseOptions, useEmulators, { scope: accountScope(account.uid) });
  try {
    await other.ready();
    const found = other.currentUser();
    return found?.uid === account.uid && (await other.access(found)).approved === false;
  } catch {
    return false;
  } finally {
    await other.close().catch(() => {});
  }
}

/** Takes refused accounts without a vault out of the list. `checkAccess` does the same for the one in use. */
async function forgetRefusedAccounts() {
  if (!firebaseOptions) return;
  for (const account of savedAccounts()) {
    if (account.uid === currentAccount()?.uid && !account.out) continue;
    if (account.deleting || (await accountVaults(account.uid)).length || !await isRefused(account)) continue;
    if (await dropRefused(account.uid).catch(() => false)) renderAccounts();
  }
}

/** After the current account is removed or deleted. */
function chooseOrSignIn() {
  if (!mustChooseAccount()) return openSignInAfterLogOut();
  navigation.clear();
  showAccountsPage('switch');
  renderLocked();
  showSplash(false);
}

function openSignIn() {
  navigation.leave(() => location.assign(new URL('../../auth.html', import.meta.url)));
}

// --- Several accounts on one device. Only the current one has an open vault and settings in memory.

const belongsTo = (item, account) => vaultOwner(item) === `${firebaseOptions?.projectId}:${account.uid}`;

async function accountVaults(uid) {
  const account = savedAccount(uid);
  return account ? (await (await ensureStore()).profiles()).filter(item => belongsTo(item, account)) : [];
}

/** What is left to do on this device once the server has deleted an account. Tells whether a vault could not be deleted. */
async function finishDeletion(uid, vaults) {
  let kept = false;
  for (const item of await accountVaults(uid)) {
    if (vaults.includes(item.id)) try {
      await removeLocalVault(item);
      continue;
    } catch { kept = true; }
    await releaseVault(item);
  }
  await endAccountSession(uid, 'accounts.logOutUnsure');
  forgetAccount(uid);
  return kept;
}

// Kept while the page is open, because Firebase deletes the session as soon as it notices that the account is gone.
const deletingSessions = new Map();

/** Finishes deleting an account when the app stopped in the middle, but only if the account is really gone. Tells if it did. */
async function resumeDeletions() {
  if (!firebaseOptions || !savedAccounts().some(item => item.deleting)) return false;
  return withAccountsLock(async () => {
    let finished = false;
    for (const { uid, deleting } of savedAccounts().filter(item => item.deleting)) {
      if (!deleting.gone) {
        const saved = deletingSessions.get(uid) ?? await savedSession(firebaseOptions.apiKey, accountScope(uid), uid);
        if (!saved) continue;
        deletingSessions.set(uid, saved);
        const exists = await accountExists(firebaseOptions.apiKey, useEmulators, saved);
        if (exists) noteDeletion(uid, undefined); // The server never got the request, or refused it.
        if (exists !== false) continue; // Without an answer, the next start asks again.
      }
      await finishDeletion(uid, deleting.vaults ?? []);
      finished = true;
    }
    return finished;
  });
}

const accountPages = createAccountPages({
  el, node, t,
  open: { account: uid => void openAccount(uid), sheet: openAccountSheet },
  loadPhoto: async uid => {
    if (currentPhoto && uid === currentAccount()?.uid) return currentPhoto;
    for (const item of (await accountVaults(uid)).sort((a, b) => b.created - a.created)) {
      const photo = await loadPreview(item.id).catch(() => '');
      if (photo) return photo;
    }
    return '';
  },
});

let codeOpen = false; // The page for the code of the second step. Back then leads to the page before it.
const signIn = bindSignIn({
  desktop,
  connect: async () => (await import('./sync/firebase.js')).firebaseConnection(firebaseOptions, useEmulators, { temporary: true }),
  askingForCode: now => {
    if (now) navigation.visit({ ...currentPage(), code: true });
    codeOpen = now;
    renderAddAccount();
  },
  // The window of Google opens only on the sign-in page. The security header of this page keeps it out.
  openGoogle: desktop || android ? undefined : () => {
    leaveNote('hirz.google-sign-in', '1'); // Without it that page shows both ways.
    openSignIn();
  },
  signedIn: async (temporary, account, isCurrent) => {
    const current = currentAccount();
    if (current && !current.out && current.uid === account.uid) return closeAddAccount();
    try {
      if (!await keepSignIn(temporary, account, isCurrent, leaveAccount)) return false;
      openActiveAccount();
      return true;
    } catch (error) {
      showSplash(false);
      if (error.key === 'access.pending') void forgetRefusedAccounts().catch(() => {});
      throw error;
    }
  },
});

function renderAddAccount() {
  const asking = !el('second-step').hidden;
  const title = asking ? 'sync.signIn' : accountsTitle;
  if (['add', 'password'].includes(accountsPage)) el('accounts-title').textContent = t(title);
  el('account-ways').hidden = asking || accountsPage !== 'add';
  el('email-sign-in').hidden = asking || accountsPage !== 'password';
  if (el('email-sign-in').hidden) hidePasswords(el('email-sign-in'));
}

/** Shows one of the account pages, or none. `from` is the account page that Back has just left. */
function showAccountsPage(page, from = '') {
  const adding = ['add', 'password'].includes(page);
  if (page !== accountsPage) {
    if (accountsPage && !(adding && accountsPage === 'add')) signIn.cancel();
    if (page === 'switch') el('account-email').reset();
  }
  accountsPage = page;
  el('shell').classList.toggle('accounts-layout', Boolean(page));
  el('accounts').hidden = !page;
  el('locked').hidden = Boolean(session || page);
  el('unlocked').hidden = !session || Boolean(page);
  el('sidebar').hidden = el('laptop-frame').hidden = !session || adding;
  if (session && layout.wide()) renderLaptopFrame();
  if (!page) return;
  renderAccounts();
  pageScroller().scrollTo(0, 0);
  const target = { manage: el('accounts-manage'), add: from === 'password' ? el('account-email').elements.email : el('accounts-add') }[from];
  (target ?? el('accounts-title')).focus({ preventScroll: true });
}

function renderAccounts() {
  if (!accountsPage) return;
  accountPages.render({
    page: accountsPage,
    accounts: savedAccounts(),
    currentUid: currentAccount()?.uid,
    canGoBack: accountsPage !== 'switch' || !mustChooseAccount(),
    wide: layout.wide(),
    title: { switch: 'profile.switch', manage: 'accounts.manage' }[accountsPage] ?? accountsTitle,
  });
  el('lock-options').hidden = Boolean(session) || accountsPage !== 'switch' || mustChooseAccount()
    || el('shell').classList.contains('start-layout');
  renderAddAccount();
}

function openAccountsPage(page) {
  if (!session) {
    automaticUnlock = false;
    stopPasskeyRequest();
  }
  navigation.visit({ ...currentPage(), accounts: page });
  showAccountsPage(page);
}

function openAddAccount(email = '') {
  accountsTitle = email ? 'sync.signIn' : 'accounts.add';
  openAccountsPage('add');
  el('account-email').elements.email.value = email;
}

/** Back to the list, from the first or the second page of Add account. */
function closeAddAccount() {
  while (['add', 'password'].includes(accountsPage) && navigation.back());
}

async function openAccount(uid) {
  const account = savedAccount(uid);
  if (!account) return renderAccounts();
  if (account.out) return openAddAccount(account.email);
  if (uid === currentAccount()?.uid) return void navigation.back();
  let opening;
  try {
    opening = await withAccountsLock(async () => {
      // Another tab may have logged it out or removed it meanwhile.
      if (!savedAccount(uid) || savedAccount(uid).out) return false;
      await leaveAccount();
      activateAccount(account);
      return true;
    });
  } catch {
    showSplash(false);
    return message('accounts.switchFailed', 15_000);
  }
  if (opening) openActiveAccount();
  else renderAccounts();
}

/**
 * Ends the use of the current account before another one becomes the current one: its vault is locked, and
 * Android no longer fills its logins. If the app stops right after this, no account is mixed up.
 */
async function leaveAccount() {
  ++accessCheck;
  automaticUnlock = false;
  if (session) lock('vault.locked');
  message();
  showSplash(true);
  await dropAutofillSnapshot();
}

/** Opens the app again with the account that is now the current one, as a new page with new memory. */
function openActiveAccount() {
  ++accessCheck;
  showSplash(true);
  navigation.leave(() => location.reload());
}

let sheetAccount = '';
function openAccountSheet(uid) {
  const account = savedAccount(uid);
  if (!account) return renderAccounts();
  sheetAccount = uid;
  accountPages.renderSheet(account);
  el('account-sheet').showModal();
}

async function logOutAccount(uid) {
  if (uid === currentAccount()?.uid && authUser) return signOutAccount();
  // Logins that Android saved for a locked vault of this account stay, and wait for it to sign in again.
  await withAccountsLock(() => endAccountSession(uid, 'accounts.logOutUnsure'));
  if (uid === currentAccount()?.uid || !isAnySignedIn()) openSignInAfterLogOut();
  else renderAccounts();
}

/** What Remove would delete for good, as the keys of the warnings to show. */
async function unsyncedWarnings(uid) {
  const warnings = new Set();
  for (const item of await accountVaults(uid)) {
    if (!item.cloud) warnings.add('accounts.removeLocalOnly');
    else if (item.rotation || item.nameEdit || (await store.pending(item.id)).length
      || (await store.list(item.id)).some(row => row.conflict)
      || (android && await devicePlugin.autofillWaiting({ profile: item.id }).then(({ waiting }) => waiting, () => true))) {
      warnings.add('accounts.removeUnsynced');
    }
  }
  return [...warnings];
}

const removeDialog = el('remove-account-dialog');
const removeForm = removeDialog.querySelector('form');
function showRemoveWarnings(warnings) {
  removeForm.dataset.warned = warnings.join();
  el('remove-account-warning').hidden = !warnings.length;
  el('remove-account-warning').replaceChildren(...warnings.map(key => node('p', t(key))));
}

async function openRemoveAccount(uid) {
  const account = savedAccount(uid);
  if (!account) return;
  const warnings = await unsyncedWarnings(uid);
  if (!accountsPage || removeDialog.open) return;
  removeForm.dataset.account = uid;
  removeForm.querySelector('.form-message').textContent = '';
  el('remove-account-email').textContent = account.email;
  showRemoveWarnings(warnings);
  removeDialog.showModal();
}

removeForm.onsubmit = event => {
  event.preventDefault();
  const uid = removeForm.dataset.account;
  void action(removeForm, async () => {
    const account = savedAccount(uid);
    if (!account) return removeDialog.close();
    // Something may have changed while the question was open.
    const warnings = await unsyncedWarnings(uid);
    if (warnings.some(key => !removeForm.dataset.warned.split(',').includes(key))) return showRemoveWarnings(warnings);
    const current = uid === currentAccount()?.uid;
    if (current) {
      ++accessCheck;
      lock('vault.locked');
      message();
    }
    try {
      await withAccountsLock(async () => {
        await endAccountSession(uid, 'accounts.removeUnsure'); // Nothing is deleted before this is certain.
        for (const item of await accountVaults(uid)) await removeLocalVault(item);
        if (android) await devicePlugin.forgetAutofillAccount({ account: accountScope(uid) }).catch(() => {});
        forgetAccount(uid);
      });
    } catch (error) {
      if (current && mustChooseAccount()) chooseOrSignIn();
      else if (accountsPage) renderAccounts();
      // Locking the vault closed the dialog. It comes back, so the user can try again.
      if (!removeDialog.open) removeDialog.showModal();
      throw error.key === 'accounts.removeUnsure' ? error : new VaultUiError('accounts.removeFailed');
    }
    removeDialog.close();
    if (current || !savedAccounts().length) chooseOrSignIn();
    else renderAccounts();
  }, event.submitter);
};

el('accounts-back').onclick = el('accounts-done').onclick = navigation.back;
el('accounts-open').onclick = () => openAccountsPage('switch');
el('accounts-add').onclick = () => openAddAccount();
el('accounts-manage').onclick = () => openAccountsPage('manage');
el('account-email').onsubmit = event => {
  event.preventDefault();
  const email = event.currentTarget.elements.email.value.trim();
  openAccountsPage('password');
  el('email-sign-in').elements.email.value = email;
  el('email-sign-in').elements.password.focus();
};
el('account-log-out').onclick = event => {
  el('account-sheet').close();
  void action(null, () => logOutAccount(sheetAccount), event.currentTarget);
};
el('account-remove').onclick = event => {
  el('account-sheet').close();
  void action(null, () => openRemoveAccount(sheetAccount), event.currentTarget);
};

// Another tab can switch, log out or remove an account. This page never goes on with the old one.
function followActiveAccount() {
  if (!isOtherAccountActive()) return renderAccounts();
  showSplash(true);
  if (session) lock('vault.locked');
  showSplash(true);
  location.reload();
}
onAccountsChanged(followActiveAccount);
window.addEventListener('pageshow', event => { if (event.persisted) followActiveAccount(); });

el('profile-logout').onclick = el('lock-logout').onclick = signOutAccount;
el('cloud').onclick = () => {
  renderCloud(); // It also has a text while the account is still being checked, and changes by itself after that.
  el('sync').showModal();
};

authForm.onsubmit = event => event.preventDefault();
el('sync-replace-cancel').onclick = () => {
  el('sync-replace-confirm').hidden = true;
  el('sync-actions').querySelector('.danger')?.focus();
};
el('sync-replace-submit').onclick = event => {
  if (!el('sync-replace-confirm').hidden) void attach(event.currentTarget, true);
};

el('access-management').onclick = openManageAccess;
el('access-refresh').onclick = () => void action(manageForm, refreshAccessList, el('access-refresh'));

// On a wide window "Approve email" stands beside the field, so it also comes after it for the Tab key.
const wideAccess = matchMedia('(min-width: 900px)');
function placeApprove() {
  const end = manageForm.querySelector('.form-end');
  const focused = end.contains(document.activeElement) && document.activeElement;
  if (wideAccess.matches) manageForm.querySelector('.eye-field').after(end);
  else manageForm.append(end);
  if (focused) focused.focus();
}
wideAccess.addEventListener('change', placeApprove);
placeApprove();

function openManageAccess() {
  if (!accessAdmin || session) return;
  el('manage-access').showModal();
  void action(manageForm, refreshAccessList);
}

async function refreshAccessList() {
  const account = user;
  const rows = await connection.listAccess();
  if (!accessAdmin || account !== user || !el('manage-access').open) return;
  const list = el('access-list');
  list.replaceChildren();
  el('access-empty').hidden = rows.length > 0;
  list.hidden = !rows.length;
  for (const row of rows) {
    const item = node('li', '', 'access-row');
    const details = node('div');
    const label = node('bdi', row.id);
    const status = row.legacy ? (row.active ? 'admin.active' : 'admin.revoked')
      : row.firstAccess ? 'admin.joined' : 'admin.pending';
    details.append(label, node('p', t(status), 'muted access-status'));
    if (row.firstAccess) {
      const date = new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' }).format(row.firstAccess);
      details.append(node('p', date, 'muted access-date'));
    }
    if (!row.active && !row.legacy) details.append(node('p', t('admin.revoked'), 'muted access-revoked'));
    const toggle = button(t(row.active ? 'admin.revoke' : 'admin.restore'), () => {
      void action(manageForm, async () => {
        if (!accessAdmin) return;
        await connection.setAccess(row.id, !row.active, row.legacy);
        await refreshAccessList();
      }, toggle);
    }, 'side-button');
    const actions = node('div', '', 'access-actions');
    actions.append(toggle);
    if (!row.active && ![account.uid, account.email?.toLowerCase()].includes(row.id)) {
      actions.append(button(t('account.delete'), () => {
        accessRemoval = { row, item };
        el('remove-access-email').textContent = row.id;
        el('remove-access').showModal();
      }, 'side-button access-delete'));
    }
    item.append(details, actions);
    list.append(item);
  }
}

el('remove-access-form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    if (!accessAdmin || !accessRemoval) return;
    if (!navigator.onLine) throw new VaultUiError('error.syncOffline');
    const { row, item } = accessRemoval;
    await connection.removeAccess(row.id, row.legacy);
    if (accessRemoval?.item === item) el('remove-access').close();
    item.remove();
    const list = el('access-list');
    list.hidden = !list.children.length;
    el('access-empty').hidden = !list.hidden;
    el('access-refresh').focus({ preventScroll: true });
  });
};

manageForm.onsubmit = event => {
  event.preventDefault();
  void action(manageForm, async () => {
    if (!accessAdmin) throw new VaultUiError('access.required');
    const email = manageForm.elements.email.value.trim().toLowerCase();
    if (!/^[a-z0-9._+%~-]+@[a-z0-9.-]+[.][a-z]{2,}$/.test(email)) {
      throw new VaultUiError('error.emailInvalid');
    }
    await connection.setAccess(email, true);
    manageForm.reset();
    await refreshAccessList();
  }, event.submitter);
};

async function attach(trigger, replace = false) {
  const current = user;
  const item = profile;
  const ticket = generation;
  const isCurrent = () => ticket === generation && current === user && item?.id === profile?.id;
  if (cloudLinkActive || !item || item.cloud || (replace &&
    (cloudRepair?.ticket !== ticket || cloudRepair.account !== current || cloudRepair.id !== item.id))) return;
  cloudLinkActive = true;
  await action(authForm, async () => {
    if (!current || !item || !navigator.onLine) throw new VaultUiError('error.syncOffline');
    const cloud = connection.identity(current);
    const candidate = await store.updateProfile(item.id, existing => {
      const selected = existing.cloud ?? existing.linking;
      if (selected && selected !== cloud) throw new VaultUiError('error.linkingOther');
      if (existing.rotation) throw new VaultUiError('error.rotationPending');
      return { linking: cloud };
    });
    if (!isCurrent()) return;
    // Only a code in the shared format works on every device. An older one stays here until it is replaced.
    const recovery = hasOldRecoveryCode(candidate) ? undefined : candidate.recovery;
    const nameEnvelope = candidate.name
      ? await session.call('sealName', candidate.header.vaultId, 1, candidate.name) : undefined;
    if (!isCurrent()) return;
    let attached;
    try {
      attached = replace
        ? await connection.replaceBrokenVault(current.uid, candidate.header, isCurrent, nameEnvelope, recovery)
        : await connection.attach(current.uid, candidate.header, nameEnvelope, recovery);
    } catch (error) {
      if (isCurrent() && error instanceof VaultUiError) {
        if (error.key === 'error.cloudSyncFormat') {
          cloudRepair = { ticket, account: current, id: item.id };
          if (el('sync').open) renderCloud();
        } else if (error.key === 'error.cloudRepairChanged') {
          cloudRepair = undefined;
          if (el('sync').open) renderCloud();
        }
      }
      throw error;
    }
    if (!attached) {
      cloudRepair = undefined;
      if (isCurrent() && el('sync').open) renderCloud();
      await store.updateProfile(item.id, existing =>
        existing.linking === cloud && !existing.cloud ? { linking: undefined } : {});
      throw new VaultUiError('error.cloudAlreadyExists');
    }
    const bound = await store.updateProfile(item.id, existing => {
      if (existing.cloud && existing.cloud !== cloud) throw new VaultUiError('error.linkedOther');
      if (!sameHeader(existing.header, candidate.header)) throw new VaultUiError('error.cloudMismatch');
      return { cloud, linking: undefined, further: attached.further };
    });
    if (isCurrent()) {
      cloudRepair = undefined;
      profile = bound;
      watchVault(current);
      renderCloud();
      renderConnection();
      await syncFromDialog();
    }
  }, trigger, cloudErrorMessage).finally(() => { cloudLinkActive = false; });
}

/** Downloads the cloud vault, or the `chosen` one of several. With several and none chosen, it opens the page that lists them. */
async function downloadVault(trigger = el('sync-actions').querySelector('button'), form = authForm, chosen) {
  const current = user;
  const ticket = generation;
  const opened = cloudVaultsRequest;
  await action(form, async () => {
    if (!chosen && current && (profiles.some(item => item.further)
      || navigator.onLine && await connection.hasFurtherVaults(current.uid))) {
      if (ticket === generation && current === user && !session) openCloudVaults();
      return;
    }
    if (!current || !navigator.onLine) throw new VaultUiError('error.syncOffline');
    const further = chosen?.further || undefined;
    const place = further ? furtherPlace(current.uid, chosen.vaultId) : firstPlace(current.uid);
    const isCurrent = () => ticket === generation && current === user && !session;
    let remote;
    try {
      remote = await connection.getVault(place);
    } catch (error) {
      if (error.key !== 'error.vaultDeleting') throw error;
      // Its deletion stopped half way. The list says so, and can finish it.
      if (isCurrent() && opened === cloudVaultsRequest) chosen ? void loadCloudVaults() : openCloudVaults();
      return;
    }
    const { header, nameEnvelope, recovery, created } = remote;
    if (!header) throw new VaultUiError('error.noCloudVault');
    if (!isCurrent()) return;
    const cloud = connection.identity(current);
    const candidates = (await store.profiles()).filter(item =>
      item.cloud === cloud || (!item.cloud && item.linking === cloud));
    let local = candidates.find(item => sameHeader(item.header, header))
      ?? candidates.find(item => item.header.vaultId === header.vaultId);
    if (!local) {
      const records = [];
      for await (const batch of connection.pull(place)) {
        if (!isCurrent()) return;
        records.push(...batch.map(frame => ({ id: frame.id, envelope: frame.envelope, synced: frame })));
      }
      if (!sameHeader(await connection.getHeader(place), header)) throw new VaultUiError('error.cloudMismatch');
      if (!isCurrent()) return;
      local = await store.installCloud({
        id: crypto.randomUUID(), header, nameEnvelope, recovery, created: Date.now(), cloudCreated: chosen?.created,
        cloudSince: created, cloud, further, settings: {},
      }, records);
    } else {
      const previous = local.header;
      let rotated;
      local = await store.updateProfile(local.id, stored => {
        if (!sameHeader(stored.header, previous) || (stored.rotation && !sameHeader(stored.rotation, header))) {
          throw new VaultUiError('error.cloudMismatch');
        }
        const metadata = !stored.nameEdit && nameEnvelope ? { nameEnvelope } : {};
        const moved = stored.cloud && Boolean(stored.further) !== Boolean(further);
        const binding = { cloud, linking: undefined, further, rotation: undefined, ...metadata, ...(moved && { cloudSince: 0 }) };
        const patch = remoteVaultPatch({ ...stored, ...binding }, { header, recovery }, cloud);
        if (patch.header) rotated = stored;
        return { ...binding, ...patch, ...(rotated && { resetRecovery: undefined }) };
      });
      if (rotated) invalidateLocalUnlock(rotated);
    }
    if (ticket !== generation || current !== user) return;
    if (chosen && opened !== cloudVaultsRequest) return reloadProfiles(); // The list was left meanwhile, perhaps for another vault.
    if (choosing) navigation.visit({ ...currentPage(), choosing: false });
    choosing = false;
    selectedId = local.id;
    await reloadProfiles();
    for (const id of ['cloud-vaults', 'sync']) if (el(id).open) el(id).close();
    message('sync.downloaded');
  }, trigger, cloudErrorMessage);
}

let cloudVaultsRequest;
let cloudVaultsState = '';
let unfinishedDeletion; // The row whose deletion the open box asks about.

/** The page with the cloud vaults of the account. It asks the server only when it opens, on a retry and when it was offline. */
function openCloudVaults() {
  el('cloud-vaults').showModal();
  void loadCloudVaults();
}

async function loadCloudVaults() {
  const account = user;
  const request = cloudVaultsRequest = {};
  const isCurrent = () => request === cloudVaultsRequest && account === user && el('cloud-vaults').open;
  if (!navigator.onLine) return showCloudVaults('offline');
  showCloudVaults('loading');
  try {
    const rows = await connection.listVaults(account.uid);
    if (isCurrent()) showCloudVaults(rows.length ? 'list' : 'empty', rows);
  } catch {
    if (isCurrent()) showCloudVaults(navigator.onLine ? 'error' : 'offline');
  }
}

function showCloudVaults(state, rows = []) {
  cloudVaultsState = state;
  if (!state) cloudVaultsRequest = undefined;
  el('cloud-vaults-list').inert = false;
  const text = { loading: 'cloudVaults.loading', offline: 'error.syncOffline', empty: 'error.noCloudVault' }[state];
  el('cloud-vaults-state').textContent = text ? t(text) : '';
  el('cloud-vaults-state').hidden = !text;
  cloudVaultsForm.querySelector('.form-message').textContent = state === 'error' ? t('error.generic') : '';
  cloudVaultsForm.querySelector('.form-end').hidden = state !== 'error';
  el('cloud-vaults-list').hidden = !rows.length;
  el('cloud-vaults-list').replaceChildren(...rows.map(cloudVaultRow));
}

function cloudVaultRow(vault) {
  const row = node('li', '', 'access-row');
  // One whose password change did not finish needs its download again, and so does one that is in another place now.
  const here = profiles.find(item => item.cloud === connection.identity(user) && item.header.vaultId === vault.vaultId
    && (!item.rotation || vault.deleting) && Boolean(item.further) === vault.further);
  const details = node('div');
  const name = node('bdi', here && (here.name || !here.nameEnvelope) ? profileLabel(here) : unopenedName(vault.created, vault.vaultId));
  name.id = `cloud-vault-${vault.vaultId}`;
  details.append(name);
  if (vault.deleting) details.append(node('p', t('cloudVaults.unfinished'), 'muted'));
  const actions = node('div', '', 'access-actions');
  if (here) actions.append(node('p', t('cloudVaults.here'), 'muted')); // It also finishes its own deletion.
  else if (vault.deleting) {
    const finish = button(t('cloudVaults.finish'), () => {
      unfinishedDeletion = { account: user, vault };
      el('finish-deletion-vault').textContent = name.textContent;
      el('finish-deletion').showModal();
    }, 'side-button access-delete');
    finish.setAttribute('aria-describedby', name.id);
    actions.append(finish);
  } else {
    const download = button(t('cloudVaults.download'), async () => {
      const list = el('cloud-vaults-list'), opened = cloudVaultsRequest;
      list.inert = true; // One at a time.
      await downloadVault(download, cloudVaultsForm, vault);
      if (opened === cloudVaultsRequest) list.inert = false;
    }, 'side-button');
    download.setAttribute('aria-describedby', name.id);
    actions.append(download);
  }
  row.append(details, actions);
  return row;
}

el('cloud-vaults-retry').onclick = () => void loadCloudVaults();

el('finish-deletion-form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    const chosen = unfinishedDeletion;
    if (!chosen || chosen.account !== user) return;
    if (!navigator.onLine) throw new VaultUiError('error.syncOffline');
    let gone;
    try {
      gone = await connection.finishDeletion(chosen.account.uid, chosen.vault);
    } catch (error) {
      if (error.code === 'unavailable') await connection.reconnect().catch(() => {}); // So that the next press tries at once.
      throw new VaultUiError(error.code === 'permission-denied' || error.code === 'unauthenticated'
        ? 'error.cloudDeleteAccess' : 'error.finishDeletion');
    }
    if (unfinishedDeletion === chosen) el('finish-deletion').close();
    if (chosen.account !== user) return;
    if (gone) message('cloudVaults.deleted');
    if (el('cloud-vaults').open) void loadCloudVaults();
  });
};

async function syncFromDialog() {
  try {
    await runSync(true);
    if (el('sync').open) el('sync').close();
    if (session) message('sync.complete');
  } catch (error) {
    const feedback = authForm.querySelector('.form-message');
    if (el('sync').open) feedback.textContent = cloudErrorMessage(error);
  }
}

function runSync(manual = false, reconnect = manual) {
  const worker = session;
  const current = user;
  const item = profile;
  const ready = !maintenance && navigator.onLine && worker && current && item?.cloud === connection?.identity(current);
  if (!ready) {
    if (manual) return Promise.reject(new VaultUiError('error.syncOffline'));
    return;
  }
  const isCurrent = () => !maintenance && session === worker && user === current &&
    profile?.id === item.id && sameUnlockState(profile, item);
  if (syncTask?.worker !== worker || !sameUnlockState(syncTask.item, item)) {
    const task = { worker, item, again: false, movedAt: Date.now() };
    syncTask = task;
    task.promise = (async () => {
      try {
        do {
          task.again = false;
          const latest = (await store.profiles()).find(value => value.id === item.id);
          if (!isCurrent()) return;
          if (!latest) return;
          if (!sameUnlockState(item, latest)) {
            lock('vault.credentialsChanged');
            return;
          }
          await synchronize({
            store, remote: connection, user: current, profile: latest, isCurrent,
            reseal: rows => worker.call('reseed', rows),
            syncName: async cloudName => {
              if (!await syncVaultName(worker, current, latest, cloudName, isCurrent)) task.again = true;
            },
            progress: left => {
              task.left = left;
              task.movedAt = Date.now();
              renderSyncProgress();
            },
          });
          if (isCurrent()) {
            syncRetry.reset();
            checkRetry.reset();
            refusalChecked = false;
            watchRecords(worker, current, item);
            await showUpTo(await savedCursor(item));
          }
        } while (task.again && isCurrent());
      } catch (error) {
        void trySyncAgain(error, task, isCurrent);
        throw error;
      } finally {
        if (syncTask === task) syncTask = undefined;
        renderSyncProgress();
      }
    })();
    renderSyncProgress();
  } else {
    syncTask.again = true;
  }
  if (!manual) return syncTask.promise.catch(() => {});
  return syncTask.promise.catch(async error => {
    // The connection may be back already, or the sync that was running began without it. A press tries again at once.
    if (!reconnect || error?.code !== 'unavailable' || !isCurrent()) throw error;
    await connection.reconnect();
    return runSync(true, false);
  });
}

/**
 * The server refused a request, so the account may have lost its access. The full check answers that at once. When the
 * account is fine, a `further` vault is refused by rules that do not know it, and the account is checked once a minute at most.
 */
function noticeRefusal(error, further = false) {
  if (!['permission-denied', 'unauthenticated'].includes(error?.code) && !isRevokedSession(error?.code)) return false;
  if (further && refusalChecked && !accessPending && error.code === 'permission-denied' && Date.now() - checkedAt < 60_000) return true;
  // A check that runs already may have its answer from before, and one that found nothing wrong is not repeated at once.
  if (refusalChecked || accessPending) checkRetry.later(checkAgain);
  else {
    refusalChecked = true;
    checkAgain();
  }
  return true;
}

/** A sync that failed runs again soon while something waits for it. Otherwise the live watch and the regular check are enough. */
async function trySyncAgain(error, { worker, item, wanted }, isCurrent) {
  if (!isCurrent() || noticeRefusal(error, item.further)) return;
  const waits = wanted || !(error instanceof VaultUiError) && !liveWatch.has(worker) || await store.profiles()
    .then(async all => all.find(value => value.id === item.id)?.nameEdit || (await store.pending(item.id)).length > 0).catch(() => false);
  if (!waits || !isCurrent()) return;
  syncRetry.later(async () => {
    if (!navigator.onLine) return; // The sync that comes with the connection does it.
    if (error?.code === 'unavailable' && !syncTask) await connection.reconnect().catch(() => {});
    if (runSync() && wanted) syncTask.wanted = true;
  });
}

let closedRun = 0, closedUploads = Promise.resolve();
/** The changes that wait in closed vaults go up once: at the start, with the connection, and when another vault opens. */
function uploadClosedVaults(account) {
  const run = ++closedRun;
  // The run before ends after the change that it is sending, so no change is sent by both.
  closedUploads = closedUploads.then(() => uploadClosedOnce(account, () => run === closedRun)).catch(() => {});
  return closedUploads;
}

async function uploadClosedOnce(account, isLatest) {
  const cloud = connection.identity(account);
  for (const item of await store.profiles()) {
    const isCurrent = () => isLatest() && user === account && navigator.onLine && profile?.id !== item.id;
    if (item.cloud !== cloud || item.rotation || !isCurrent()) continue;
    // Whatever goes wrong, the changes stay here, and the sync of the vault says it once it is open.
    await uploadWaiting({ store, remote: connection, user: account, profile: item, isCurrent }).catch(() => {});
  }
}

const savedCursor = async item => (await store.profiles()).find(value => value.id === item.id)?.cursor;
/** Shows the saved items again, which go up to `cursor`. */
async function showUpTo(cursor) {
  const worker = session;
  await refresh();
  if (session === worker) shownCursor = cursor;
}

/** What another device uploads is here within seconds, not only at the next regular sync. */
function watchRecords(worker, account, item) {
  liveWatch.start(worker, {
    observe: (changed, ended) => connection.observeRecords(vaultPlace(account.uid, item), changed, ended),
    failed: error => noticeRefusal(error, item.further),
    idle: () => syncTask?.promise.catch(() => {}),
    synced: async () => {
      const cursor = await savedCursor(item);
      if (session === worker && cursor && !(shownCursor && reached(shownCursor, cursor))) await showUpTo(cursor);
      return cursor;
    },
    // Nobody sees it on a hidden page, and Android uploads by itself then. The sync that comes with the page brings all of it.
    sync: () => {
      if (document.hidden) return undefined;
      const running = runSync();
      if (running) syncTask.wanted = true; // The cloud has something that is not here yet.
      return running;
    },
  });
}

async function syncVaultName(worker, account, item, envelope, isCurrent) {
  const vaultId = item.header.vaultId;
  const publish = Boolean(item.name && (item.nameEdit || !envelope));
  if (!publish && (!envelope || sameEnvelope(item.nameEnvelope, envelope) && item.name)) return true;
  let name = item.name;
  if (publish) {
    const revision = envelope?.revision ?? 0;
    envelope = await worker.call('sealName', vaultId, revision + 1, name);
    if (!isCurrent()) return true;
    if (!await connection.publishVaultName(vaultPlace(account.uid, item), item.header, revision, envelope)) return false;
  } else {
    name = await worker.call('openName', vaultId, envelope);
  }
  if (!isCurrent()) return true;
  const saved = await store.updateProfile(item.id, current =>
    current.nameEdit === item.nameEdit && sameHeader(current.header, item.header)
      ? { name, nameEnvelope: envelope, nameEdit: undefined } : {});
  if (isCurrent()) {
    profile = saved;
    profiles = profiles.map(value => value.id === saved.id ? saved : value);
    showVaultName(saved.name);
  }
  return true;
}

function reopened() {
  try { return sessionStorage.getItem('hirz.reopened') === '1'; } catch { return false; }
}

// The account is still saved on this device, so a second start finds it. More starts would not help.
async function reopenForSavedAccount(opening) {
  try {
    if (reopened() || !await opening.hasSavedAccount()) return false;
    sessionStorage.setItem('hirz.reopened', '1');
  } catch {
    return false;
  }
  stopPasskeyRequest();
  location.reload();
  return true;
}

function updateAuth(next, allowCachedApproval = true) {
  if (!next && !authUser && allowCachedApproval && !navigator.onLine && !desktop) next = cachedApproval(null);
  if (authUser && next?.uid !== authUser.uid) {
    accessAdmin = false;
    el('access-list').replaceChildren();
    if (!next) cachedApproval(authUser, false);
    choosing = creatingAnother = false;
    user = undefined;
    watchVault(undefined);
    checkRetry.reset();
    refusalChecked = false;
    profiles = [];
    selectedId = '';
    lock();
  }
  // A vault can open on this device before the session is known. It closes again when that is not its account.
  if (session && !user && (!next || vaultOwner(profile) !== `${firebaseOptions.projectId}:${next.uid}`)) lock('access.required');
  authUser = next;
  noSession = !next;
  if (next) {
    rememberAccount(next);
    // For example right after an update: its vault is here already.
    if (savedAccount(next.uid)?.fresh) void accountVaults(next.uid).then(vaults => { if (vaults.length) keepAccount(next.uid); }).catch(() => {});
  }
  const leaving = next ? false : noteSignedOut().catch(() => false);
  if (next) try { sessionStorage.removeItem('hirz.reopened'); } catch { /* It was never set. */ }
  if (!next && !user) {
    stopPasskeyRequest();
    renderLocked();
    showSplash(false); // The start screen again, while it is not certain which page follows.
  }
  el('profile-logout').disabled = !next;
  closedUploadsDue = Boolean(next);
  const accessPromise = checkAccess(next)
    .then(async current => { if (current !== false && !await leaving) return resumeVault(); })
    .catch(error => {
      if (next === authUser) showSplash(false);
      message(errorKey(error));
    });
  if (next && splash.style.display !== 'none' && !passkeyRequest && !currentAccount()?.fresh) {
    const owner = connection?.identity(next);
    void store.profiles().then(available => {
      if (next !== authUser || session) return;
      if (!hasAutoQuickUnlockCandidate(available, {
        supportsPasskeys: supportsPasskeys(),
        desktop,
        windowsSessionLocked,
        owner,
        isUsable: isVaultPasskeyUsable,
      })) {
        showSplash(false);
      }
    }).catch(() => {});
  }
  void accessPromise;
  if (el('sync').open) renderCloud();
}

/**
 * Nobody is signed in on this page: the first start, after a log out, or because the session ended somewhere else,
 * for example after a password change. Tells whether the sign-in page opens.
 */
async function noteSignedOut() {
  const account = currentAccount();
  if (account?.deleting && await resumeDeletions() && !currentAccount()) {
    chooseOrSignIn();
    return true;
  }
  if (await connection?.hasSavedAccount() !== false) { // It may still be there, on slow storage.
    if (authUser || user || accountsPage || !reopened()) return false;
    openSignIn(); // A second start did not find it either.
    return true;
  }
  if (account && !account.out) await withAccountsLock(async () => {
    if (authUser || currentAccount()?.uid !== account.uid) return;
    markLoggedOut(account.uid);
    await endBackgroundSync(account.uid).catch(() => {}); // The next start tries again.
  });
  const now = currentAccount();
  if (activeAccount() && isOtherAccountActive()) return false; // This page is about to open that account.
  if (authUser || accountsPage || now && !now.out) return false;
  openSignInAfterLogOut();
  return true;
}

window.addEventListener('online', () => {
  renderConnection();
  if (connection) updateAuth(connection.currentUser());
  if (cloudVaultsState === 'offline') void loadCloudVaults();
});
window.addEventListener('offline', renderConnection);
function checkAgain() {
  if (!navigator.onLine || !authUser || accessPending) return;
  const account = authUser;
  void checkAccess(account)
    .then(current => { if (current !== false && !session) return resumeVault(); })
    .catch(() => { if (account === authUser) showSplash(false); });
}
setInterval(checkAgain, REGULAR_CHECK);
// The full check also opens a new connection, which a dead one needs: after the device slept, or when a sync stands still.
// This only looks at the clock here and asks the server nothing.
let clockSeen = Date.now();
setInterval(() => {
  const now = Date.now(), slept = now - clockSeen > 90_000; // A hidden page may only look once a minute.
  clockSeen = now;
  const stands = syncTask && now - syncTask.movedAt > 30_000;
  if (stands) syncTask.movedAt = now;
  if (slept || stands) checkAgain();
}, 10_000);

function updateInterfaceLanguage() {
  applyLanguage();
  el('settings-language').value = language();
  renderPreferences();
  if (session) renderWorkspace();
  renderLocked();
  renderAccounts();
  renderConnection();
  renderRows();
  if (session) void refresh(); // The order depends on the language.
  if (securityDialog.open) {
    renderSecurity();
    renderBackupSettings();
  }
  if (noticeKey) el('notice').textContent = t(noticeKey);
}

el('settings-language').onchange = event => {
  setLanguage(event.target.value);
  updateInterfaceLanguage();
};

async function start() {
  el('unlock-submit').disabled = true;
  el('import').disabled = true;
  loadLanguage();
  updateInterfaceLanguage();
  const saved = await ensureStore().then(opened => opened.profiles()).catch(error => { storageFailed = true; throw error; });
  // Before anything can remove an account, because its settings go with it.
  for (const item of saved) if (!item.settings) await keepEarlierSettings(item).catch(() => {});
  if (desktop) {
    await listen('hirz-session-lock', () => {
      windowsSessionLocked = true;
      if (session) lock('vault.locked');
      else {
        stopPasskeyRequest();
        showSplash(false);
      }
    });
    await listen('hirz-left', lockOnLeaving);
    // Windows Hello has read what it needs, so the page reads the sealed items while the prompt is open. The other
    // platforms have a database, which is fast.
    await listen('hirz-hello-asks', ({ payload }) => void store?.list(payload).catch(() => {}));
    await listen('hirz-session-unlock', () => {
      windowsSessionLocked = false;
    });
    legacyPending = await invoke('legacy_available');
  }
  await resumeDeletions().catch(() => {}); // The next start tries again.
  if (android) await checkAutofillSnapshot().catch(() => {}); // The next start tries again.
  await applyScreenshotPreference().catch(() => message('preference.screenshotsFailed'));
  await reloadProfiles();
  selectedId = profiles[0]?.id ?? '';
  renderLocked();
  const rawProfiles = await store.profiles();
  const cached = firebaseOptions ? cachedApproval(null) : null;
  const cachedOwner = firebaseOptions ? (cached ? `${firebaseOptions.projectId}:${cached.uid}` : null) : undefined;
  // Right after a sign-in the only vault opens at once. Otherwise the user chooses first.
  const chosen = !justSignedIn || !hasLegacy() && rawProfiles.filter(item => vaultOwner(item) === cachedOwner).length === 1;
  const earlyCandidate = (chosen && (firebaseOptions ? cachedOwner : !desktop))
    ? findAutoQuickUnlockCandidate(rawProfiles, {
      supportsPasskeys: supportsPasskeys(),
      desktop,
      windowsSessionLocked,
      owner: cachedOwner ?? undefined,
      isUsable: isVaultPasskeyUsable,
    })
    : undefined;
  const shared = !mustChooseAccount() && host.openVault && await openShared().catch(() => false);
  starting = false;
  if (!session) renderLocked();
  if (mustChooseAccount()) {
    chooseOrSignIn();
  } else if (shared) {
    // It is on screen already.
  } else if (earlyCandidate && !document.hidden && automaticUnlock && !passkeyRequest && !session) {
    automaticUnlock = false;
    selectedId = earlyCandidate.id;
    void runAutoQuickUnlock();
  } else if (firebaseOptions && (!isAnySignedIn() || currentAccount()?.fresh)) {
    // Nothing shows before the sign-in page, which opens once it is certain that there is no session, or, right
    // after a sign-in, before the page for the first vault.
  } else if (desktop ? !hasAutoQuickUnlockCandidate(rawProfiles, {
    supportsPasskeys: supportsPasskeys(),
    desktop,
    windowsSessionLocked,
    isUsable: isVaultPasskeyUsable,
  }) : !earlyCandidate) {
    showSplash(false);
  }
  renderConnection();
  el('unlock-submit').disabled = false;
  el('import').disabled = false;
  if (android && 'serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistration().then(old => old?.unregister()).catch(() => {});
  } else if (!desktop && !host.openVault && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register(new URL('../../sw.js', import.meta.url)).catch(() => {
      message('error.offlineSetup');
    });
  }
  if (desktop && !firebaseOptions) {
    message('access.windowsFirebaseMissing');
  }
  // Without a signed-in account there is no session to open until the user chooses one.
  if (firebaseOptions && !mustChooseAccount()) {
    // For example a removed account whose session could not be deleted. It must not sign in by itself.
    if (!expectsSession(currentScope()) && !await endSession(firebaseOptions.apiKey, currentScope())) {
      noSession = true;
      throw new VaultUiError('accounts.logOutUnsure');
    }
    const { firebaseConnection } = await import('./sync/firebase.js');
    const opening = firebaseConnection(firebaseOptions, useEmulators, { scope: currentScope() });
    await opening.ready();
    if (!opening.currentUser() && await reopenForSavedAccount(opening)) return;
    connection = opening; // From here on the sign-in button works.
    renderLocked();
    connection.observe(updateAuth);
    if (el('sync').open) renderCloud();
  }
  // The next start tries both again.
  void endUnlistedSessions().then(forgetRefusedAccounts).catch(() => {});
}

/** Autofill keeps the logins of the current account only, also when the app stopped in the middle of a switch. */
async function checkAutofillSnapshot() {
  if (!firebaseOptions || !hasAccountList()) return; // Right after an update there is only one account.
  const account = currentAccount();
  const own = account && !account.out ? await accountVaults(account.uid) : [];
  await keepAutofillSnapshotOf(own.map(item => item.id));
}

/** Ends the sessions that no account in the list explains, for example of a sign-in that was cut off. */
async function endUnlistedSessions() {
  if (!firebaseOptions || !hasAccountList()) return; // Right after an update the list is not there yet.
  await withAccountsLock(async () => {
    for (const scope of await savedScopes(firebaseOptions.apiKey)) {
      if (!expectsSession(scope)) await endSession(firebaseOptions.apiKey, scope);
    }
    for (const account of savedAccounts()) if (account.out) await endBackgroundSync(account.uid).catch(() => {});
  });
}

void start().then(() => { if (!firebaseOptions) void resumeVault(); }).catch(error => {
  startFailed = true;
  showSplash(false);
  renderLocked();
  const key = errorKey(error, 'error.setup');
  if (!storageFailed || key === 'error.quota') message(key); // The page itself tells the rest.
});

const deviceTheme = window.matchMedia('(prefers-color-scheme: dark)');
let nightMode = null; // Android reports a change itself, because its WebView may keep the old answer.

function applyThemeMode(mode) {
  const resolved = mode === 'system' ? (nightMode ?? deviceTheme.matches ? 'dark' : 'light') : mode;
  document.documentElement.dataset.theme = resolved;
  localStorage.setItem(settingName('theme'), mode);
  showSystemBars();
}

// The bars of the phone are outside the page: Android paints them, and an installed web app reads theme-color.
function showSystemBars() {
  const color = getComputedStyle(document.documentElement).getPropertyValue('--system-bars').trim()
    .replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3');
  document.querySelector('meta[name="theme-color"]').content = color;
  if (android) void devicePlugin.setSystemBarColor({ color }).catch(() => {});
}

const savedTheme = localStorage.getItem(settingName('theme')) || 'system';
applyThemeMode(savedTheme);
const followDevice = () => {
  if ((localStorage.getItem(settingName('theme')) || 'system') === 'system') applyThemeMode('system');
};
deviceTheme.addEventListener('change', followDevice);
if (android) {
  void devicePlugin.addListener('nightModeChanged', ({ dark }) => {
    nightMode = dark;
    followDevice();
  }).catch(() => {});
}

const themePicker = document.getElementById('theme-picker');
if (themePicker) {
  themePicker.value = savedTheme;
  themePicker.onchange = event => applyThemeMode(event.target.value);
}

const clearClipboardBtn = document.getElementById('clear-clipboard-btn');
if (clearClipboardBtn) {
  clearClipboardBtn.onclick = async () => {
    try {
      if (android) await devicePlugin.clearClipboard();
      else if (desktop) await invoke('clear_clipboard');
      else await navigator.clipboard.writeText('');
      clearClipboardTracking();
      message('clipboard.cleared');
    } catch {
      message('clipboard.unavailable');
    }
  };
}
function setTab(next, kind = '', folderId = '') {
  if (!session) return;
  clearPasswordHistoryView();
  clearRecordView();
  selecting = false;
  selectedRows.clear();
  notificationsOpen = false;
  if (accountsPage) showAccountsPage('');
  tab = next;
  collection = next === 'browse' ? kind : 'password';
  folder = folderId;
  filter = '';
  el('search').value = '';
  renderWorkspace();
  renderRows();
  pageScroller().scrollTo(0, 0);
}

function currentPage() {
  if (!session) return { tab: 'home', accounts: accountsPage, creating: creatingAnother, choosing, code: codeOpen };
  return {
    accounts: accountsPage, code: codeOpen, tab, collection: tab === 'browse' ? collection : '', folder, notifications: notificationsOpen,
    record: recordViewRow?.id ?? '', passwords: historyPage() ? historyViewRow.id : '',
    // The list keeps its search, or the same scroll position would show other items.
    filter, search: el('search').value,
  };
}

function openTab(next, kind = '', folderId = '') {
  if (!session) return;
  // Home is the first page. Nothing is behind it.
  if (next === 'home') navigation.start();
  else navigation.visit({ tab: next, collection: kind, folder: folderId });
  setTab(next, kind, folderId);
}

// Puts a page back as it was left. Only navigation.js calls this, for every way to go back.
function showPage(page) {
  if (codeOpen && !page.code) signIn.cancel();
  if (!session) {
    if (!page.accounts && mustChooseAccount()) return false;
    if (page.choosing && !choosing) {
      ++generation;
      stopPasskeyRequest();
      el('unlock-form').reset();
      chooseVault();
    } else if (creatingAnother && !page.creating) leaveCreating();
    if (!page.accounts && firebaseOptions && !authUser && !mayUnlock()) {
      openSignInAfterLogOut();
      return true;
    }
    showAccountsPage(page.accounts || '');
    return true;
  }
  const find = id => rows.find(row => row.id === id && row.info && !row.info.trashed && !row.conflict);
  const record = find(page.record);
  const passwords = find(page.passwords);
  if ((page.record && !record) || (page.passwords && !passwords) || (page.folder && !find(page.folder))) return false;
  const left = currentPage();
  if (left.tab !== page.tab || left.collection !== page.collection || left.folder !== page.folder) {
    setTab(page.tab, page.collection, page.folder);
    filter = page.filter ?? '';
    el('search').value = page.search ?? '';
    renderRows();
  }
  clearPasswordHistoryView();
  if (left.record !== page.record) clearRecordView();
  notificationsOpen = Boolean(page.notifications);
  if (notificationsOpen) renderNotifications();
  renderWorkspace();
  if (left.accounts !== (page.accounts || '')) showAccountsPage(page.accounts || '', left.accounts);
  if (collectionSort().mode === 'used' || layout.wide()) renderRows();
  const pending = [
    record && !recordViewRow && openRecordView(record, false),
    passwords && openPasswordHistoryScreen(passwords, false),
  ].filter(Boolean);
  focusLeftPage(left, page);
  const scroll = () => {
    if (page.scroll) reserveRows();
    pageScroller().scrollTo(0, page.scroll ?? 0);
  };
  scroll();
  const ticket = [recordViewRequest, historyViewRequest];
  if (pending.length) void Promise.all(pending).then(() => {
    if (ticket[0] === recordViewRequest && ticket[1] === historyViewRequest) scroll();
  });
  page.reopen?.();
  return true;
}

/**
 * Rows off the screen keep a place of their usual height. With large text a row is taller, so there all of them are laid
 * out. Otherwise the list would move to other items whenever it is made again.
 */
function reserveRows() {
  const list = el('records');
  const row = list.querySelector('.record:has(small)');
  if (!row) return;
  row.style.contentVisibility = 'visible';
  list.classList.toggle('laid-out', row.offsetHeight > parseFloat(getComputedStyle(row).minHeight) + 1);
  row.style.contentVisibility = '';
}

// Moves the focus to the control that opened the page that was left.
function focusLeftPage(left, page) {
  if (page.record || page.passwords || page.notifications) return;
  const id = left.record || left.passwords || left.folder;
  if (page.accounts) return;
  const target = left.accounts ? el('switch-account')
    : left.notifications ? el('notifications-open')
    : id ? [...el('records').querySelectorAll('.record-open')].find(control => control.dataset.recordId === id) ?? el('add')
      : page.tab === 'browse' ? (page.collection ? el('browse-back') : el('browse-panel').querySelector('button'))
        : undefined;
  target?.focus({ preventScroll: true });
}

function openCollection(kind, folderId) {
  openTab('browse', kind, folderId);
  el('workspace-heading').focus({ preventScroll: true });
}

function renderNotifications() {
  const documents = rows.filter(row => row.info?.type === 'document' && !row.info.trashed);
  const due = findDueDocumentReminders(documents.map(row => ({ ...row.info, id: row.id })));
  el('notifications-empty').hidden = due.length > 0;
  el('notifications-list').replaceChildren(...due.map(({ item, reminder }) => {
    const entry = button('', () => {
      const row = documents.find(current => current.id === item.id);
      if (!row) return;
      noteItemUse(row.id);
      void openRecordView(row);
    }, 'notification-entry');
    const body = node('span');
    const status = reminder.status === 'expired'
      ? t('document.expiredBadge')
      : reminder.status === 'reminder_due' ? t('document.reminderDue')
        : t('document.dueSoonBadge', { count: number(reminder.daysRemaining) });
    body.append(node('strong', item.title), node('small', status));
    entry.append(itemIcon(item), body);
    return entry;
  }));
}

el('notifications-open').onclick = () => {
  if (layout.wide()) {
    if (!layout.closePages()) return;
    if (notificationsOpen) return void el('notifications-back').focus();
    if (tab !== 'home' || recordViewRow || historyPage() || accountsPage) openTab('home');
  }
  navigation.visit({ ...currentPage(), notifications: true });
  notificationsOpen = true;
  renderNotifications();
  renderWorkspace();
  pageScroller().scrollTo(0, 0);
  el('notifications-back').focus();
};
el('notifications-back').onclick = navigation.back;

// The kinds of items above the list of a laptop. A phone has them on Browse.
const VAULT_KINDS = ['password', 'passkey', 'note', 'card', 'contact', 'document'];

function renderLaptopFrame() {
  const kind = tab === 'browse' ? collection : '';
  const inVault = tab === 'home' || VAULT_KINDS.includes(kind);
  markPage(el('laptop-frame'), notificationsOpen || accountsPage ? '' : folder ? `folder:${folder}` : inVault ? 'vault' : kind);
  el('laptop-frame').dataset.page = notificationsOpen ? 'notifications' : tab === 'tools' ? 'tools' : '';
  el('vault-kinds').hidden = !inVault;
  const focused = el('vault-kinds').contains(document.activeElement);
  const kinds = browseSections.filter(([name]) => VAULT_KINDS.includes(name));
  const chip = (label, icon, pressed, open) => {
    const control = button('', open);
    const glyph = node('span', '', 'icon icon-' + icon);
    glyph.setAttribute('aria-hidden', 'true');
    control.append(...(icon ? [glyph] : []), node('span', t(label)));
    control.setAttribute('aria-pressed', String(pressed));
    return control;
  };
  el('vault-kinds').replaceChildren(chip('item.all', 'layers', !kind, () => openTab('home')),
    ...kinds.map(([name, label, icon]) => {
      const control = chip(label, icon, name === kind, () => openTab('browse', name));
      control.dataset.kind = name;
      control.title = t(label);
      return control;
    }));
  fitKinds();
  if (focused) el('vault-kinds').querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
}

/** All kinds stay in one row: closer together, then smaller. Only where even that has no room, the closed ones show just their icon. */
function fitKinds() {
  const nav = el('vault-kinds');
  if (!nav.clientWidth) return;
  for (const fit of ['', 'close', 'small', 'smallest', 'icons']) {
    nav.dataset.fit = fit;
    if (nav.scrollWidth <= nav.clientWidth) return;
  }
}
let kindsWidth = 0;
new ResizeObserver(([{ contentRect }]) => {
  if (contentRect.width === kindsWidth) return;
  kindsWidth = contentRect.width;
  fitKinds();
}).observe(el('vault-kinds'));

/** The folders in the sidebar and the letters of the account. They follow every change of the vault. */
function renderLaptopVault() {
  const letters = initials(user?.email || profile?.name || '');
  for (const id of ['laptop-photo', 'profile-avatar']) el(id).dataset.initials = letters;
  renderFolders(el('laptop-folder-list'), rows.filter(row => row.info?.type === 'folder' && !row.info.trashed && !row.conflict)
    .sort((a, b) => a.place - b.place), {
    open: row => { if (layout.closePages()) openCollection('folder', row.id); },
    menu: row => { if (layout.closePages()) void showItem(row); },
    menuLabel: t('item.actions'),
  });
}

function renderWorkspace() {
  const browsing = tab === 'browse';
  const home = tab === 'home';
  const section = browsing && browseSections.find(([kind]) => kind === collection);
  const items = home || Boolean(section);
  el('shell').classList.toggle('collection-layout', Boolean(section));
  if (!section || recordViewRow && !besideList()) el('shell').classList.remove('section-empty-layout'); // renderRows() decides for a list.
  el('shell').classList.toggle('folder-layout', browsing && collection === 'folder' && !folder);
  el('shell').classList.toggle('home-layout', home);
  // Password Health and the breach scanner open a record over Tools.
  const tools = tab === 'tools' && !recordViewRow && !historyPage();
  el('shell').classList.toggle('overview-layout', (browsing && !section) || tools);
  el('shell').classList.toggle('tool-record-layout', tab === 'tools' && !tools);
  el('shell').classList.toggle('browse-overview', browsing && !section);
  el('shell').classList.toggle('profile-layout', tab === 'profile');
  renderSelectBar();
  const wide = layout.wide();
  const beside = Boolean(recordViewRow) && items && !notificationsOpen && besideList();
  el('shell').classList.toggle('panel-layout', beside);
  el('shell').classList.toggle('one-folder', Boolean(folder));
  const homeActions = home && !notificationsOpen && (!recordViewRow || beside) && !historyPage();
  el('notifications-open').hidden = !homeActions && !wide;
  el('home-options').hidden = !homeActions;
  el('notifications-view').hidden = !notificationsOpen;
  el('shell').classList.toggle('notifications-layout', notificationsOpen);
  const addHost = home && !wide ? document.querySelector('.top-actions') : el('collection-actions');
  if (el('add').parentElement !== addHost) addHost.append(el('add'));
  for (const control of document.querySelectorAll('[data-tab]')) {
    const selected = control.dataset.tab === tab;
    control.classList.toggle('active', selected);
    if (selected) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  const folderTitle = folder && rows.find(row => row.id === folder)?.info?.title;
  el('workspace-heading').textContent = folderTitle || (section ? t(section[1]) : t(home && wide ? 'laptop.vault' : `tab.${tab}`));
  el('browse-back').hidden = !section || wide;
  if (!section) el('section-options').hidden = true;
  el('add').hidden = !items || (home && !homeActions) || ['trash', 'shared', ...(wide ? [] : ['passkey'])].includes(collection);
  el('password-history-view').hidden = !historyViewRow;
  el('note-view').hidden = !recordViewRow || historyPage();
  el('workspace-title-bar').hidden = (Boolean(recordViewRow) && !beside) || historyPage() || (home && !wide) || notificationsOpen || tab === 'profile';
  el('vault-header-bar').hidden = true;
  el('workspace-records').hidden = !items || (Boolean(recordViewRow) && !beside) || historyPage() || notificationsOpen;
  el('browse-panel').hidden = !browsing || Boolean(collection);
  if (!browsing) el('shared-empty-import').hidden = true;
  el('tools-panel').hidden = !tools;
  el('profile-panel').hidden = tab !== 'profile';
  el('active-account').textContent = user?.email || profile?.name || t('profile.local');
  el('profile-logout').disabled = !authUser;
  if (tab === 'browse') renderWorkspaceCards(el('browse-panel'), browseSections.map(([kind, label, icon, tone]) =>
    [label, icon, () => openCollection(kind), undefined, tone]));
  if (tab === 'tools') renderWorkspaceCards(el('tools-panel'), [
    // No action yet: the card is shown as coming soon.
    ['tool.masking', 'tool-email-mask', undefined, undefined, undefined, 'tool'],
    ['tool.breach', 'tool-breach-target', () => void openBreachScanner(), undefined, undefined, 'tool'],
    ['tool.health', 'tool-health-heart', () => void inspectPasswords(), undefined, undefined, 'tool'],
    ['tool.generator', 'tool-generator', () => passwordGenerator.open(), undefined, undefined, 'tool'],
    ['tool.emergency', 'tool-emergency-lifebuoy', () => openEmergencyAccess(), undefined, undefined, 'tool'],
    ...(wide ? [['sync.title', 'cloud', () => el('cloud').click(), undefined, undefined, 'tool']] : []),
    // Only vaults that already hold these addresses need a way to read them.
    ...(savedEmailAliases().length ? [['tool.oldEmails', 'tool-old-email', openOldEmails, undefined, undefined, 'tool']] : []),
  ]);
  renderBackupReminder();
  if (wide) {
    renderLaptopVault();
    renderLaptopFrame();
  }
}

function renderEditorFields() {
  const kind = editor.elements.type.value;
  for (const section of editor.querySelectorAll('[data-editor-kind]')) {
    const active = section.dataset.editorKind === kind;
    section.hidden = !active;
    for (const input of section.querySelectorAll('input, select')) input.disabled = !active;
  }
  el('editor').dataset.kind = kind;
  el(kind === 'note' ? 'editor-note-slot' : 'editor-other-note').append(el('editor-note-label'));
  const noteKey = kind === 'note' ? 'editor.typeNote' : 'editor.note';
  el('editor-note-caption').dataset.i18n = noteKey;
  el('editor-note-caption').textContent = t(noteKey);
  resizeEditorNote();
  const isDocument = kind === 'document';
  el(isDocument ? 'editor-document-attachments' : 'editor-default-attachments').append(el('editor-attachments-section'));
  el('editor-attachments-help').hidden = !isDocument;
  el('editor-drop-text').replaceChildren(...marked(t('attach.drop', { size: number(MAX_ATTACHMENT_BYTES / 1024 / 1024) })));
  el('editor-document-details').hidden = !isDocument;
  for (const input of el('editor-document-details').querySelectorAll('input, select')) input.disabled = !isDocument;
  el('editor-extra').hidden = kind === 'folder';
  el('android-package-field').hidden = !android || kind !== 'password';
  el('item-folder-field').hidden = kind === 'folder';
  el('editor-add-totp').hidden = !authenticatorEnabled() || !el('editor-totp-section').hidden;
  editor.elements.totp.disabled = kind !== 'password' || !authenticatorEnabled();
  editor.elements.cardNumber.required = kind === 'card' && !draft;
  el('card-number-required').hidden = !editor.elements.cardNumber.required;
  const label = t(kind === 'document' ? 'editor.documentTitle.' + editor.elements.documentKind.value : kind === 'card' ? 'editor.creditCard' : 'item.' + kind);
  el('editor-title').textContent = kind === 'contact' ? t('editor.addContact')
    : kind === 'note' ? t(draft ? 'editor.editNote' : 'editor.addNote')
      : t(draft ? 'editor.editType' : 'editor.addType', { type: label });
  // On a laptop a new folder asks only for its name.
  const newFolder = kind === 'folder' && !draft && layout.wide();
  if (newFolder) el('editor-title').textContent = t('laptop.addFolder');
  el('editor').toggleAttribute('data-new-folder', newFolder);
  const titleKey = kind === 'folder' && layout.wide() ? 'folder.nameRequired' : 'editor.titleRequired';
  el('editor-title-caption').dataset.i18n = titleKey;
  el('editor-title-caption').textContent = t(titleKey);
  const typeIcon = itemIcon({ type: kind });
  const glyph = { password: 'empty-password', note: 'empty-note', card: 'empty-card', contact: 'new-contact', folder: 'folder-filled',
    document: documentIcon(editor.elements.documentKind.value) }[kind];
  if (glyph) typeIcon.firstElementChild.className = 'icon icon-' + glyph;
  el('editor-kind-icon').replaceChildren(typeIcon);
  for (const control of editor.querySelectorAll('[data-reveal-field]')) setCardVisibility(control, false);
}

function resizeEditorNote() {
  const measure = el('editor-note-measure');
  const value = editor.elements.type.value === 'note' ? editor.elements.notes.value : '';
  measure.textContent = value.endsWith('\n') ? value + '\u00a0' : value;
}
editor.elements.notes.addEventListener('input', resizeEditorNote);

function setCardVisibility(control, visible) {
  const input = editor.elements[control.dataset.revealField];
  input.type = visible ? 'text' : 'password';
  const label = input.parentElement.querySelector('label').textContent.replace(/\*$/, '');
  control.setAttribute('aria-label', t(visible ? 'editor.hideNamed' : 'editor.showNamed', { field: label }));
  control.setAttribute('aria-pressed', String(visible));
}

async function commitItemChange(row, changes) {
  const worker = session;
  const item = profile;
  if (!worker || !item) return;
  const original = await worker.call('open', row.id, row.envelope);
  if (!original || session !== worker) return;
  const envelope = await worker.call('seal', row.id, row.envelope.revision + 1,
    { ...original, ...changes, modifiedAt: Date.now() });
  if (session !== worker) return;
  await store.commit(item.id, row.id, row.envelope, envelope);
}

async function duplicateContact(row) {
  const worker = session;
  const vault = profile;
  if (!worker || !vault) return;
  const original = await worker.call('open', row.id, row.envelope);
  if (session !== worker || original?.type !== 'contact' || original.trashed) return;
  const id = await worker.call('id');
  const pending = [];
  const attachments = [];
  if (original.attachments.length) {
    const envelopes = new Map((await store.list(vault.id)).map(entry => [entry.id, entry.envelope]));
    for (const attachment of original.attachments) {
      const attachmentId = await worker.call('id');
      const chunkIds = [];
      for (const [index, chunkId] of attachment.chunkIds.entries()) {
        if (session !== worker || !envelopes.has(chunkId)) throw new VaultUiError('attach.failed');
        const chunk = await worker.call('openAttachmentChunk', chunkId, envelopes.get(chunkId));
        if (!chunk || chunk.parentId !== row.id || chunk.attachmentId !== attachment.id || chunk.index !== index) {
          throw new VaultUiError('attach.failed');
        }
        const newId = await worker.call('id');
        const envelope = await worker.call('seal', newId, 1, {
          ...chunk, type: 'attachmentChunk', title: 'Attachment chunk', parentId: id, attachmentId,
        });
        chunkIds.push(newId);
        pending.push({ id: newId, envelope });
      }
      attachments.push({ ...attachment, id: attachmentId, chunkIds });
    }
  }
  const envelope = await worker.call('seal', id, 1, { ...original, attachments, sharedWith: [], modifiedAt: Date.now() });
  if (session !== worker) return;
  await store.append(vault.id, [...pending, { id, envelope }]);
  if (session !== worker) return;
  await refresh();
  if (session !== worker) return;
  message('contact.duplicated');
  void runSync();
}

async function changeItem(row, changes) {
  const worker = session;
  if (!worker) return;
  await commitItemChange(row, changes);
  if (session !== worker) return;
  await refresh();
  void runSync();
}

el('site-icons').onchange = event => {
  savePreference('siteIcons', String(event.target.checked));
  renderRows();
};
function matchesFillTarget(item, target) {
  if (target.quick) return item.type === 'password' && !item.trashed;
  if (target.nativeApp !== false && target.signature && linkedApps(item).some(app => app.pkg === target.pkg && app.signature === target.signature)) return true;
  if (target.host) {
    const host = target.host.toLowerCase().replace(/^www\./, '');
    return [item.url, ...(item.websites ?? [])].some(value => {
      const url = safeWebsite(value);
      if (!url || url.protocol !== 'https:' || url.port) return false;
      const savedHost = url.hostname.toLowerCase().replace(/^www\./, '');
      return savedHost === host;
    });
  }
  return false;
}

async function completeSiteCredential(worker, item, ticket) {
  // Older native bridges can still serve Autofill without Credential Manager.
  const targetRequest = await devicePlugin.siteCredentialRequest?.().catch(() => null);
  if (!targetRequest?.request) return;
  try {
    const target = JSON.parse(targetRequest.request);
    const current = () => worker === session && item.id === profile?.id && ticket === renderVersion;
    if (!current() || target.profile !== item.id) throw new Error('Vault changed');
    const { hash, clientDataJSON } = await siteClient(target);
    if (!current()) throw new Error('Vault changed');
    let id, result;
    if (target.create) {
      const alg = siteAlgorithm(target.options);
      const excluded = new Set((target.options.excludeCredentials ?? []).filter(x => x.type === 'public-key').map(x => x.id.replace(/=+$/, '')));
      if (excluded.size) {
        for (const row of rows.filter(x => x.info?.type === 'password' && !x.info.trashed)) {
          const { siteKey } = await worker.call('detail', row.id, row.envelope);
          if (siteKey?.rp === target.rp && excluded.has(siteKey.id)) throw new Error('Already registered');
        }
      }
      const recordId = await worker.call('id');
      const key = await worker.call('createSitePasskey', recordId, target.rp, target.options.user, alg);
      if (!current()) throw new Error('Vault changed');
      await store.commit(item.id, recordId, undefined, key.envelope);
      id = key.id;
      result = { attestationObject: key.attestationObject, authenticatorData: key.authenticatorData,
        publicKeyAlgorithm: key.publicKeyAlgorithm, publicKey: key.publicKey, transports: ['internal'] };
      // Publish the new credential to the native selection index before returning.
      await refresh();
      void runSync();
    } else {
      const row = rows.find(x => x.id === target.record && !x.conflict && !x.info?.trashed);
      if (!row) throw new Error('Account unavailable');
      const allowed = target.options.allowCredentials ?? [];
      const assertion = await worker.call('signSitePasskey', row.id, row.envelope, target.rp, hash,
        allowed.map(x => x.type === 'public-key' ? x.id.replace(/=+$/, '') : null));
      if (!current()) throw new Error('Vault changed');
      ({ id, ...result } = assertion);
    }
    if (worker !== session || item.id !== profile?.id) throw new Error('Vault changed');
    result.clientDataJSON = clientDataJSON;
    const response = JSON.stringify(siteResponse(target.create, target.options, id, result));
    await devicePlugin.finishSiteCredential({ response });
  } catch {
    await devicePlugin.finishSiteCredential({});
  }
}

async function showAutofillChoices(worker, ticket) {
  const { target } = await devicePlugin.autofillTarget();
  if (!target || worker !== session || ticket !== renderVersion) return;
  const dialog = el('fill-picker');
  const choices = el('fill-choices');
  choices.replaceChildren();
  el('fill-destination').textContent = target.quick ? t('fill.search') : t('fill.to', { name: target.host || target.pkg });
  const search = node('input');
  search.type = 'search';
  search.placeholder = t('settings.autofill') + ' · ' + t('fill.search');
  if (target.quick || target.manual) choices.append(search);
  const options = [];
  const filterChoices = () => {
    const query = search.value.trim().toLowerCase();
    for (const option of options) option.element.hidden = !(option.match || query) || !option.label.includes(query);
  };
  search.oninput = filterChoices;
  for (const row of rows) {
    if (row.info?.type !== 'password' || row.info.trashed || row.conflict) continue;
    const match = matchesFillTarget(row.info, target);
    if (target.recordId && (row.id !== target.recordId || !match)) continue;
    if (!match && !target.manual) continue;
    const group = node('div');
    options.push({ element: group, match, label: [row.info.title, row.info.username, row.info.url].join(' ').toLowerCase() });
    choices.append(group);
    if (target.quick) {
      group.append(node('p', row.info.title));
      for (const field of ['username', 'password']) {
        group.append(button(t('fill.copy', { field: t('field.' + field) }), async () => {
          if (!(await devicePlugin.autofillTarget()).target?.quick) return;
          if (worker === session && ticket === renderVersion) void copyField(row, field);
        }));
      }
      continue;
    }
    const field = node('select');
    if (target.unknown) {
      for (const key of ['username', 'password', 'otp']) field.add(new Option(key === 'otp' ? 'OTP' : t('field.' + key), key));
      group.append(field);
    }
    const choose = button([row.info.title, row.info.username].filter(Boolean).join(' · '), () => void action(null, async () => {
      if (session !== worker || ticket !== renderVersion) return;
      const latest = (await store.list(profile.id)).find(value => value.id === row.id);
      if (!latest || latest.conflict || !sameEnvelope(latest.envelope, row.envelope)) return refresh();
      const record = await worker.call('open', row.id, latest.envelope);
      if (session === worker && ticket === renderVersion && record?.type === 'password' &&
          !record.trashed && (matchesFillTarget(record, target) || target.manual && search.value.trim() && window.confirm(t('fill.to', { name: target.host || target.pkg }) + ' — ' + record.title))) {
          const values = { username: record.username, password: record.password };
          if (target.unknown) values.field = field.value;
          if (record.totp) values.otp = await verificationCode(record.totp);
          if (session === worker && ticket === renderVersion) await devicePlugin.completeAutofill(values);
      }
    }, choose));
    group.append(choose);
  }
  filterChoices();
  if (!choices.childElementCount) choices.append(node('p', t('fill.none')));
  if (!dialog.open) dialog.showModal();
}
el('fill-cancel').onclick = () => void devicePlugin.cancelAutofill();
el('fill-picker').addEventListener('cancel', () => void devicePlugin.cancelAutofill());

let autofillActive = false;
async function refreshFillSettings() {
  if (!android) return;
  const { supported, enabled, siteCredentials, keyboardEnabled, passkeyProviderEnabled } = await devicePlugin.autofillStatus();
  el('fill-settings').hidden = false;
  autofillActive = Boolean(enabled);
  el('system-autofill').checked = autofillActive;
  el('system-autofill').disabled = !supported;
  el('site-credentials').hidden = !siteCredentials;
  el('keyboard-enabled-state').textContent = t(keyboardEnabled ? 'keyboard.on' : 'keyboard.off');
  for (const [id, state] of [['autofill-enabled-state', enabled], ['passkey-enabled-state', passkeyProviderEnabled]]) {
    el(id).textContent = t(state ? 'fill.enabled' : 'fill.disabled');
  }
  if (el('keyboard-settings').open) await refreshKeyboardSettings();
}

el('keyboard-automation').hidden = !android;
let detectionPermission = false;
async function refreshKeyboardSettings() {
  const { granted, automatic, detection, detectionRunning, shizukuInstalled, returnAfterFill } = await devicePlugin.keyboardSettings();
  el('keyboard-automatic').checked = automatic;
  el('keyboard-return').checked = returnAfterFill;
  // Android can stop the service and still list it as on. Turning the switch on then starts it again.
  el('keyboard-detection').checked = detection && detectionRunning;
  el('keyboard-detection-stopped').hidden = !detection || detectionRunning;
  detectionPermission = granted;
  el('keyboard-permission-state').textContent = t(granted ? 'keyboard.granted' : 'keyboard.required');
  // Both rows only get the permission, so they are needed again only if it is lost.
  el('keyboard-shizuku').hidden = el('keyboard-adb').hidden = granted;
  el('keyboard-shizuku-state').textContent = shizukuInstalled ? '' : t('keyboard.notInstalled');
}
el('keyboard-automation').onclick = () => void action(null, async () => {
  await refreshKeyboardSettings();
  if (session) el('keyboard-settings').showModal();
});
for (const [id, name] of [['keyboard-automatic', 'automatic'], ['keyboard-return', 'returnAfterFill']]) {
  el(id).onchange = event => void action(null, async () => {
    const { checked } = event.target;
    try {
      await devicePlugin.setKeyboardSetting({ name, enabled: checked });
    } catch (error) {
      event.target.checked = !checked;
      throw error;
    }
    await refreshFillSettings();
  });
}
el('keyboard-enable').onclick = () => void action(null, () => devicePlugin.configureKeyboard({ select: false }));
el('keyboard-select').onclick = () => void action(null, () => devicePlugin.configureKeyboard({ select: true }));
async function setLoginFieldDetection(enabled) {
  const { changed } = await devicePlugin.setLoginFieldDetection({ enabled });
  await refreshFillSettings();
  if (!changed) await devicePlugin.openLoginFieldDetection();
}
el('keyboard-detection').onchange = event => {
  const { checked } = event.target;
  event.target.checked = !checked; // The switch moves only after Android confirms the change.
  // Without the permission, Android's own page asks for the agreement.
  if (checked && detectionPermission) el('keyboard-detection-dialog').showModal();
  else void action(null, () => setLoginFieldDetection(checked));
};
el('keyboard-detection-dialog').querySelector('form').onsubmit = event => {
  event.preventDefault();
  void action(event.currentTarget, async () => {
    await setLoginFieldDetection(true);
    el('keyboard-detection-dialog').close();
  }, event.submitter);
};
el('keyboard-adb').onclick = () => void action(null, async () => {
  await devicePlugin.copyKeyboardCommand();
  message('item.copied');
});
el('keyboard-shizuku').onclick = event => void action(null, async () => {
  const { outcome } = await devicePlugin.grantKeyboardPermission();
  if (outcome === 'notInstalled') return devicePlugin.openShizuku();
  if (outcome === 'notRunning') return devicePlugin.openShizuku({ message: t('keyboard.startShizuku') });
  message(outcome === 'granted' ? 'keyboard.permissionGranted' : 'keyboard.permissionUnavailable');
  await refreshFillSettings();
}, event.currentTarget);
el('site-credentials').onclick = () => void action(null, () => devicePlugin.configureSiteCredentials());
el('fill-settings').onclick = () => {
  for (const browser of ['chrome', 'brave']) {
    el(`${browser}-autofill`).checked = preference(`browserAutofill.${browser}`) === 'true';
  }
  el('autofill-settings').showModal();
  void refreshFillSettings().catch(() => {});
};
el('system-autofill').onchange = event => {
  event.target.checked = autofillActive;
  void action(null, async () => {
    if (autofillActive) {
      await devicePlugin.disableAutofill();
      await refreshFillSettings();
      if (!autofillActive) return;
    }
    await devicePlugin.openAutofillSettings({ manage: autofillActive });
  });
};
el('open-system-autofill').onclick = () => void action(null, () => devicePlugin.openAutofillSettings({ manage: autofillActive }));

const GUIDE_ICONS = {
  'autofill.guideAndroid': 'icon-tabler-settings', 'autofill.guide.chrome': 'icon-chrome', 'autofill.guide.brave': 'icon-brave',
  'autofill.guideSamsung': 'icon-tabler-world', 'autofill.subdomainExplanation': 'icon-domain',
};
function autofillGuide(title, steps, browser) {
  const guide = el('autofill-guide');
  const launch = el('autofill-guide-open');
  el('autofill-guide-title').textContent = t(title);
  el('autofill-guide-status').textContent = '';
  el('autofill-guide-steps').replaceChildren(...steps.map(step => {
    const row = node('li', '', 'setting-row');
    const icon = node('span', '', `icon ${GUIDE_ICONS[step]}`);
    icon.setAttribute('aria-hidden', 'true');
    row.append(icon, node('span', t(step)));
    return row;
  }));
  launch.hidden = !browser;
  launch.onclick = browser ? async () => {
    const { opened } = await devicePlugin.openAutofillBrowser({ browser }).catch(() => ({}));
    if (!opened && guide.open) el('autofill-guide-status').textContent = t('autofill.browserUnavailable');
  } : null;
  guide.showModal();
}

for (const browser of ['chrome', 'brave']) {
  el(`open-${browser}-autofill`).onclick = () =>
    autofillGuide(`autofill.${browser}`, ['autofill.guideAndroid', `autofill.guide.${browser}`], browser);
  el(`${browser}-autofill`).onchange = event => savePreference(`browserAutofill.${browser}`, String(event.target.checked));
}
el('open-autofill-help').onclick = () => autofillGuide('autofill.trouble', [
  'autofill.guideAndroid', 'autofill.guide.chrome', 'autofill.guide.brave', 'autofill.guideSamsung',
]);
el('open-autofill-requests').onclick = async () => {
  const { requests } = await devicePlugin.autofillRequests();
  const time = new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'medium' });
  el('autofill-request-list').replaceChildren(...requests.map(request => {
    const row = node('li', '', 'setting-row');
    const copy = node('span', '', 'setting-copy');
    const { result, users = 0, passwords = 0, codes = 0, unclear = 0, matches } = request;
    copy.append(node('bdi', request.app), ...[time.format(request.time), request.manual && t('autofill.requestManual'),
      t(`autofill.request.${result}`, { matches }), t('autofill.requestFields', { users, passwords, codes, unclear })]
      .filter(Boolean).map(line => node('small', line)));
    row.append(copy);
    return row;
  }));
  el('autofill-request-status').textContent = requests.length ? '' : t('autofill.requestsNone');
  el('autofill-requests').showModal();
};
el('autofill-domains-info').onclick = () => autofillGuide('autofill.subdomainInfo', ['autofill.subdomainExplanation']);

el('open-autofill-domains').onclick = async () => {
  const worker = session;
  const dialog = el('autofill-domains');
  const list = el('autofill-domain-list');
  const status = el('autofill-domain-status');
  list.replaceChildren();
  status.textContent = t('autofill.loadingDomains');
  dialog.showModal();
  const hosts = [...new Set(rows.filter(({ info }) => info?.type === 'password' && !info.trashed)
    .flatMap(({ info }) => [info.url, ...(info.websites ?? [])])
    .map(safeWebsite).filter(Boolean).map(url => url.hostname))];
  try {
    const { domains } = await devicePlugin.autofillDomains({
      hosts, account: currentScope(), profile: profile.id, earlier: Boolean(vaultSettings?.earlier),
    });
    if (session !== worker || !dialog.open) return;
    status.textContent = domains.length ? '' : t('autofill.noDomains');
    for (const { domain, enabled } of domains) {
      const row = node('label', '', 'check-setting');
      const name = node('bdi', domain);
      const toggle = node('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.checked = enabled;
      toggle.onchange = async () => {
        const enabled = toggle.checked;
        toggle.disabled = true;
        status.textContent = '';
        try { await devicePlugin.setAutofillDomain({ domain, enabled, profile: profile.id }); }
        catch {
          toggle.checked = !enabled;
          if (toggle.isConnected && dialog.open) status.textContent = t('error.generic');
        } finally { toggle.disabled = false; }
      };
      row.append(name, toggle);
      list.append(row);
    }
  } catch {
    if (session === worker && dialog.open) status.textContent = t('error.generic');
  }
};
el('autofill-domains').addEventListener('close', () => el('autofill-domain-list').replaceChildren());
if (android) {
  window.addEventListener('focus', () => void refreshFillSettings().catch(() => {}));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshFillSettings().catch(() => {});
  });
  // Also behind the browser, while this vault is open.
  void devicePlugin.addListener('passkeySaved', () => void takeSavedOutside(true).catch(() => {})).catch(() => {});
  void devicePlugin.addListener('serviceSettingsChanged', () => {
    void cardReader?.refresh();
    void refreshFillSettings().catch(() => {});
  }).catch(() => {});
}

function renderAuthenticatorState() {
  const enabled = authenticatorEnabled();
  el('authenticator-switch').checked = enabled;
  el('authenticator-state').textContent = t(enabled ? 'mfa.enabled' : 'mfa.disabled');
}

function renderPreferences() {
  void refreshFillSettings().catch(() => {});
  if (session) renderPhoto(currentPhoto);
  renderVaultSettings();
}

/** Shows the settings of the open vault. */
function renderVaultSettings() {
  el('site-icons').checked = preference('siteIcons') === 'true';
  renderAuthenticatorState();
  for (const [id, key, choices, fallback, label] of [
    ['autolock-minutes', 'autolock', autolockChoices, 5, 'preference.minutes'],
    ['clipboard-seconds', 'clipboardDelay', clipboardChoices, 15, 'preference.seconds'],
  ]) {
    el(id).replaceChildren(...choices.map(value =>
      new Option(t(label, { count: number(value) }), String(value))));
    el(id).value = String(duration(key, choices, fallback));
  }
  el('allow-screenshots').disabled = !desktop && !android;
  el('allow-screenshots').checked = preference('screenshots') === 'true';
  el('screenshots-help').hidden = desktop || android;
  el('lock-on-hide').checked = preference('lockOnHide') === 'true';
  el('hide-identifiers').checked = preference('hideIdentifiers') === 'true';
}

async function applyScreenshotPreference(allowed = preference('screenshots') === 'true') {
  if (desktop) await invoke('set_capture_allowed', { allowed });
  else if (android) await devicePlugin.setCaptureAllowed({ allowed });
}

let lastHealthFindings = [];
/** One row of Password Health and of the Data breach scanner. */
function findingRow(row, title, lines, open) {
  const item = node('li');
  const control = button('', open, 'finding-row');
  const copy = node('span', '', 'finding-copy');
  copy.append(node('bdi', title), ...lines.filter(Boolean).map(line => {
    const text = node('small', line);
    text.dir = 'auto';
    return text;
  }));
  control.append(itemIcon(row?.info ?? { type: 'password', title }), copy);
  if (row) {
    const arrow = node('span', '', 'icon icon-chevron sheet-more');
    arrow.setAttribute('aria-hidden', 'true');
    control.append(arrow);
  }
  item.append(control);
  return item;
}

function renderHealthFindings() {
  const results = el('health-results');
  const filtersEl = el('health-filters');
  const filtered = lastHealthFindings.filter(item => healthFilter === 'all' || Boolean(item[healthFilter]));
  const weakCount = lastHealthFindings.filter(x => x.weak).length;
  const reusedCount = lastHealthFindings.filter(x => x.reused).length;
  const oldCount = lastHealthFindings.filter(x => x.old).length;
  const chipSpecs = [
    ['all', 'health.filterAll', lastHealthFindings.length],
    ['weak', 'health.weak', weakCount],
    ['reused', 'health.reused', reusedCount],
    ['old', 'health.old', oldCount],
  ];
  filtersEl.hidden = lastHealthFindings.length === 0;
  filtersEl.replaceChildren(...chipSpecs.map(([key, labelKey, count]) => {
    const b = button(`${t(labelKey)} (${number(count)})`, () => {
      healthFilter = key;
      renderHealthFindings();
    }, 'side-button');
    b.setAttribute('aria-pressed', String(healthFilter === key));
    return b;
  }));
  const list = node('ul', '', 'form-card');
  for (const result of filtered) {
    const badges = ['weak', 'reused', 'old', 'unknownAge'].filter(key => result[key]).map(key => t(`health.${key}`));
    const row = rows.find(r => r.id === result.id && !r.info?.trashed);
    list.append(findingRow(row, result.title, [badges.join(' · ')], () => {
      const target = rows.find(r => r.id === result.id && !r.info?.trashed);
      const dialog = el('password-health');
      const place = { filter: healthFilter, scroll: dialog.scrollTop };
      if (!target) dialog.close();
      else void openRecordView(target, true, { dialog, reopen: () => void inspectPasswords(place) });
    }));
  }
  results.replaceChildren(filtered.length ? list : node('p', t('health.clear')));
}

async function inspectPasswords({ filter: shown = 'all', scroll = 0 } = {}) {
  const worker = session;
  if (!worker) return;
  const dialog = el('password-health');
  const results = el('health-results');
  healthFilter = shown;
  lastHealthFindings = [];
  el('health-filters').hidden = true;
  results.textContent = t('health.checking');
  dialog.showModal();
  try {
    const findings = await worker.call('health', rows.filter(row => row.info && !row.unreadable)
      .map(({ id, envelope }) => ({ id, envelope })), Date.now());
    if (session !== worker || !dialog.open) return;
    lastHealthFindings = findings;
    renderHealthFindings();
    dialog.scrollTop = scroll;
  } catch (error) {
    if (session === worker && dialog.open) results.textContent = t(errorKey(error));
  }
}

el('browse-back').onclick = navigation.back;
// A plain link would add a step to the browser history that leads nowhere.
document.querySelector('.skip-link').onclick = event => {
  event.preventDefault();
  location.replace('#main');
};
for (const control of document.querySelectorAll('[data-tab]')) control.onclick = () => { if (layout.closePages()) openTab(control.dataset.tab); };
el('laptop-account').onclick = () => {
  if (!layout.closePages()) return;
  el('active-account').textContent = user?.email || profile?.name || t('profile.local');
  el('account-menu').showModal();
};
// Each of its rows leads somewhere else, so the menu goes first.
el('account-menu').addEventListener('click', event => {
  if (event.target.closest('.profile-menu button:enabled')) el('account-menu').close();
}, { capture: true });
// The gear is on every page of a laptop, also on one that lies over the others.
el('profile-settings').addEventListener('click', event => {
  if (layout.wide() && !layout.closePages()) event.stopImmediatePropagation();
}, { capture: true });
for (const kind of ['shared', 'trash']) {
  el('laptop-frame').querySelector(`[data-side="${kind}"]`).onclick = () => { if (layout.closePages()) openCollection(kind); };
}
el('laptop-add-folder').onclick = () => { if (layout.closePages()) void openEditor(undefined, 'folder'); };
el('laptop-generator').onclick = () => { if (layout.closePages()) passwordGenerator.open(); };
el('laptop-empty-trash').onclick = () => el('trash-empty-btn').click();
for (const control of document.querySelectorAll('[data-start-import]')) {
  const { startImport: from } = control.dataset;
  control.onclick = () => {
    if (from === 'spreadsheet') openImportApp('spreadsheet');
    else if (session) el(from === 'browser' ? 'import-browsers' : 'import-managers').showModal();
  };
}
// By the place of the key, so both also work with an Arabic keyboard.
document.addEventListener('keydown', event => {
  if (!session || !layout.wide() || !(event.ctrlKey || event.metaKey) || event.altKey) return;
  if (event.code === 'KeyF' && !event.shiftKey && !el('search').closest(':modal') === !document.querySelector(':modal')) {
    event.preventDefault();
    el('search').focus();
    el('search').select();
  } else if (event.code === 'KeyL' && event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) lock('vault.locked');
  }
});
layout.apply();
editor.elements.documentKind.onchange = renderEditorFields;
el('editor-add-totp').onclick = () => {
  const field = editor.elements.totp;
  el('editor-totp-section').hidden = false;
  el('editor-add-totp').hidden = true;
  field.focus();
};
for (const [row, page] of [['open-authenticator', 'authenticator-settings'],
  ['open-password-recovery', 'password-recovery']]) {
  el(row).onclick = () => el(page).showModal();
}
el('authenticator-switch').onchange = event => {
  savePreference('authenticator', String(event.target.checked));
  renderAuthenticatorState();
  if (recordViewRow) void openRecordView(recordViewRow, false);
};

const scanner = el('totp-scanner');
const camera = el('totp-camera');
let stopQr;
function stopTotpCamera() {
  stopQr?.();
  stopQr = undefined;
  camera.srcObject?.getTracks().forEach(track => track.stop());
  camera.srcObject = null;
  camera.hidden = true;
}
scanner.addEventListener('close', stopTotpCamera);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && camera.srcObject && scanner.open) scanner.close();
});
el('editor-scan-totp').onclick = async () => {
  const worker = session;
  const status = el('totp-camera-status');
  status.textContent = t('authenticator.cameraHelp');
  scanner.showModal();
  const active = () => scanner.open && el('editor').open && worker === session && authenticatorEnabled();
  try {
    const { watchQr } = await import('./totp-camera.js');
    if (!active()) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
    if (!active()) { stream.getTracks().forEach(track => track.stop()); return; }
    camera.srcObject = stream;
    camera.hidden = false;
    await camera.play();
    if (!active()) return;
    stopQr = watchQr(camera, value => {
      if (!active()) return;
      try {
        if (!/^otpauth:/i.test(value) || value.length > editor.elements.totp.maxLength) throw new Error();
        parseTotp(value);
      } catch { status.textContent = t('authenticator.invalidQr'); return; }
      editor.elements.totp.value = value;
      scanner.close();
    });
  } catch {
    if (active()) {
      stopTotpCamera();
      status.textContent = t('authenticator.cameraUnavailable');
    }
  }
};
for (const control of editor.querySelectorAll('[data-reveal-field]')) {
  control.onclick = () => setCardVisibility(control, editor.elements[control.dataset.revealField].type === 'password');
}
editor.addEventListener('submit', () => setCardVisibility(el('reveal-document'), false));
editor.elements.expiry.addEventListener('input', event => {
  const input = event.currentTarget;
  const end = input.selectionStart === input.value.length;
  const position = input.selectionStart;
  const value = formatCardExpiry(input.value, { deleting: event.inputType?.startsWith('delete') });
  if (input.value === value) return;
  input.value = value;
  if (!end) input.setSelectionRange(position, position);
});
el('editor').addEventListener('close', () => {
  if (el('editor').open) return;
  cardReader?.close();
  editor.reset();
  setCardVisibility(el('reveal-document'), false);
  el('editor-note-measure').textContent = '';
  editor.elements.country.replaceChildren();
  websiteInputs.replaceChildren();
  editorExtras.clear();
  el('editor-attachments-list').replaceChildren();
  pendingEditorFiles = [];
  draft = undefined;
  draftItem = undefined;
});
el('switch-account').onclick = () => firebaseOptions ? openAccountsPage('switch') : openSignIn();

function signOutVault() {
  const item = profile;
  if (!item) return;
  lock();
  openForgetVault(item);
}

const sessionSheet = el('session-sheet');
const sessionForm = sessionSheet.querySelector('form');
// Each choice only opens or starts its existing flow, which keeps its own checks.
const sessionActions = {
  signOut: {
    title: 'sync.signOut',
    style: 'main-button',
    hasAccount: () => Boolean(authUser),
    vault: ['vault.forget', signOutVault],
    account: ['session.signOutAccount', signOutAccount],
  },
  delete: {
    title: 'account.delete',
    style: 'danger',
    hasAccount: () => Boolean(user),
    vault: ['vault.deleteVault', openDeleteVault],
    account: ['profile.delete', openDeleteAccount],
  },
};

function renderSessionChoice() {
  const [label] = sessionActions[sessionSheet.dataset.action][sessionForm.elements.target.value];
  el('session-sheet-submit').textContent = t(label);
}

function openSessionSheet(name) {
  if (!session) return;
  const choice = sessionActions[name];
  sessionForm.reset();
  sessionSheet.dataset.action = name;
  el('session-sheet-title').textContent = t(choice.title);
  el('session-sheet-submit').className = choice.style;
  sessionForm.querySelector('[value="account"]').disabled = !choice.hasAccount();
  renderSessionChoice();
  sessionSheet.showModal();
}

sessionForm.onchange = renderSessionChoice;
sessionForm.onsubmit = event => {
  event.preventDefault();
  const [, run] = sessionActions[sessionSheet.dataset.action][sessionForm.elements.target.value];
  sessionSheet.close();
  void run();
};
el('settings-sign-out').onclick = () => openSessionSheet('signOut');
el('settings-delete').onclick = () => openSessionSheet('delete');
el('settings-import').onclick = openImportPage;
el('settings-export').onclick = () => exportBackup();
el('backup-reminder-export').onclick = () => exportBackup();
el('backup-reminder-verify').onclick = () => openVerifyBackup();
el('backup-reminder-dismiss').onclick = () => {
  const item = profile;
  if (!session || !item) return;
  const now = Date.now();
  el('backup-reminder').hidden = true;
  void store.updateProfile(item.id, () => ({ backupReminderDismissedAt: now })).then(updated => {
    if (profile?.id === updated.id) {
      profile = { ...profile, backupReminderDismissedAt: updated.backupReminderDismissedAt };
      profiles = profiles.map(p => p.id === updated.id ? { ...p, backupReminderDismissedAt: updated.backupReminderDismissedAt } : p);
    }
  }).catch(() => {});
};
el('profile-settings').addEventListener('click', () => {
  renderPreferences();
  renderBackupSettings();
});
el('hide-identifiers').onchange = event => {
  savePreference('hideIdentifiers', event.target.checked);
  renderRows();
};
el('lock-on-hide').onchange = event => savePreference('lockOnHide', event.target.checked);
el('autolock-minutes').onchange = event => {
  savePreference('autolock', event.target.value);
  activity();
};
el('clipboard-seconds').onchange = event => {
  savePreference('clipboardDelay', event.target.value);
  if (clipboard && clipboard.expiry > 0) {
    clipboard.expiry = Date.now() + copyMs();
    clearTimeout(copyTimer);
    copyTimer = setTimeout(clearClipboard, copyMs());
  }
};
el('allow-screenshots').onchange = async event => {
  const input = event.target;
  const allowed = input.checked;
  if (allowed) {
    input.checked = false;
    if (!await confirmOwner()) return;
    input.checked = true;
  }
  const id = profile?.id;
  input.disabled = true;
  try {
    await applyScreenshotPreference(allowed);
    if (id && profile?.id === id) await savePreference('screenshots', allowed);
    await applyScreenshotPreference(); // Another vault may be open now, or none.
  } catch {
    input.checked = !allowed;
    message('preference.screenshotsFailed');
  } finally {
    input.disabled = false;
  }
};

const passwordGenerator = createPasswordGenerator({
  el, node, button, action, t, number, language, message, copySecret, bindCopy,
  getSession: () => session,
  getProfileId: () => profile?.id,
  platform: android ? 'Android' : desktop ? 'Windows' : 'Web',
  save: async (value, worker) => {
    await openEditor(undefined, 'password');
    if (worker === session && el('editor').open) editor.elements.password.value = value;
  },
});
el('password-health').addEventListener('close', () => {
  if (el('password-health').open) return; // Back opened it again before this event arrived.
  lastHealthFindings = [];
  el('health-filters').hidden = true;
  el('health-results').replaceChildren();
});

async function openDeleteAccount() {
  if (!user || !session) return;
  const account = user;
  const vaults = (await store.profiles()).filter(item => belongsTo(item, account));
  if (account !== user || !session) return;
  el('delete-account-form').reset();
  el('delete-account-local').hidden = !vaults.length;
  el('delete-account-vaults').replaceChildren(...vaults.map(item => {
    const row = node('li');
    row.append(node('bdi', profileLabel(item)));
    return row;
  }));
  el('delete-account-dialog').showModal();
}
el('delete-account-form').onsubmit = event => {
  event.preventDefault();
  const account = user;
  const deleteLocal = event.currentTarget.elements.local.checked;
  void action(event.currentTarget, async () => {
    if (!account || account !== user || !session || !navigator.onLine) throw new VaultUiError('error.syncOffline');
    if (await connection.hasVaults(account.uid)) throw new VaultUiError('profile.deleteCloudFirst');
    if (account !== user || !session) return;
    const ticket = ++accessCheck;
    const kept = await withAccountsLock(async () => {
      const vaults = deleteLocal ? (await accountVaults(account.uid)).map(item => item.id) : [];
      deletingSessions.set(account.uid, await savedSession(firebaseOptions.apiKey, currentScope(), account.uid)
        .catch(() => undefined));
      noteDeletion(account.uid, { vaults });
      try {
        await connection.deleteAccount(account);
      } catch (error) {
        // After any other error the account may be gone. The next start asks the server.
        if (error.code !== 'auth/requires-recent-login') throw error;
        noteDeletion(account.uid, undefined);
        throw ticket === accessCheck ? new VaultUiError('profile.deleteRecent') : error;
      }
      noteDeletion(account.uid, { vaults, gone: true });
      cachedApproval(account, false);
      lock();
      return finishDeletion(account.uid, vaults);
    });
    if (kept) message('profile.deleteLocalFailed', 15_000);
    if (!kept || mustChooseAccount()) chooseOrSignIn();
  }, event.submitter);
};

function setRecoveryCopyLabel(key) {
  clearTimeout(recoveryCopyTimer);
  el('recovery-copy').dataset.i18n = key;
  el('recovery-copy').textContent = t(key);
}

function clearRecoveryCode() {
  setRecoveryCopyLabel('recovery.copy');
  replacementCode = undefined;
  el('recovery-code').textContent = '';
  el('recovery-result').hidden = true;
  el('recovery-copy-hint').textContent = '';
  el('recovery-reset-submit').hidden = false;
  el('recovery-confirm').hidden = true;
}

async function updateShownCode(id, change) {
  const { shownCode } = await store.updateProfile(id, current => ({ shownCode: change(current.shownCode) }));
  if (profile?.id === id) profile = { ...profile, shownCode };
}

function showRecoveryStatus(key) {
  setRecoveryText('recovery-status', key);
  if (!el('recovery-status-dialog').open) el('recovery-status-dialog').showModal();
}

// The new code opens nothing until the user confirms that it is saved. The device remembers that it was
// shown first, so a lock or restart can never leave the user trusting it.
async function showRecoveryCode(replacement, code) {
  const { worker, item, envelope } = replacement;
  await updateShownCode(item.id, () => ({ nonce: envelope.nonce, state: 'shown' }));
  if (session !== worker || !el('recovery-reset-dialog').open) return;
  replacementCode = replacement;
  if (el('recovery-reason').dataset.i18n !== 'recovery.used') el('recovery-reason').hidden = true;
  el('recovery-code').textContent = code;
  el('recovery-reset-submit').hidden = true;
  el('recovery-confirm').hidden = false;
  el('recovery-result').hidden = false;
  el('recovery-copy').focus();
}

async function copyRecoveryCode() {
  const code = el('recovery-code').textContent;
  if (!session || !code) return;
  const current = () => el('recovery-code').textContent === code;
  if (!await copySecret(session, Promise.resolve(code), 'item.copied', current) || !current()) return;
  setRecoveryCopyLabel('recovery.copied');
  const seconds = copyMs() / 1000;
  const plural = new Intl.PluralRules(language()).select(seconds);
  el('recovery-copy-hint').textContent = t(`recovery.copyHint.${plural}`, { seconds: number(seconds) });
  recoveryCopyTimer = setTimeout(() => setRecoveryCopyLabel('recovery.copy'), 2_000);
}

let savingRecovery = false;
function setSavingRecovery(saving) {
  savingRecovery = saving;
  el('recovery-reset-dialog').querySelector('[data-close]').disabled = saving;
  el('recovery-later').disabled = saving;
}

function setRecoveryText(id, key) {
  el(id).hidden = !key;
  if (!key) return;
  el(id).dataset.i18n = key;
  el(id).textContent = t(key);
}

function openRecoveryReset() {
  if (!session || maintenance || el('recovery-reset-dialog').open) return;
  el('recovery-reset-form').reset();
  clearRecoveryCode();
  const { cloud, recoveryNotice: notice, passkey } = profile;
  setRecoveryText('recovery-reason', shownCodeStatus(profile) === 'inactive' ? 'recovery.inactive'
    : notice === 'used' ? 'recovery.used'
    : cloud && ['lost', 'missing'].includes(notice) ? 'recovery.lost' : '');
  setRecoveryText('recovery-keep', cloud ? 'recovery.keepShared' : 'recovery.keep');
  setRecoveryText('recovery-explain', cloud ? 'recovery.explainShared' : 'recovery.explain');
  setRecoveryText('recovery-relock', cloud ? 'recovery.relockShared' : passkey ? 'recovery.relock' : '');
  el('recovery-retire').hidden = !hasOldRecoveryCode(profile);
  el('recovery-more').open = false;
  el('recovery-reset-dialog').showModal();
}

// Only the user closing the screen counts as an answer. A lock or restart asks again.
async function acknowledgeRecovery(id) {
  const saved = await store.updateProfile(id, current => ({
    // A vault that never had a code asks once on each device. One that lost its code keeps asking.
    ...(current.recoveryNotice === 'missing' && { recoveryNotice: 'dismissed' }),
    ...(current.shownCode?.state === 'shown' && { shownCode: { ...current.shownCode, state: 'told' } }),
  }));
  if (profile?.id === id) profile = { ...profile, recoveryNotice: saved.recoveryNotice, shownCode: saved.shownCode };
}
el('reset-recovery').onclick = openRecoveryReset;
el('recovery-later').onclick = () => el('recovery-reset-dialog').close();
el('recovery-reset-dialog').addEventListener('cancel', event => {
  if (savingRecovery) event.preventDefault();
});
el('recovery-reset-dialog').addEventListener('close', () => {
  const shown = replacementCode;
  el('recovery-reset-form').reset();
  clearRecoveryCode();
  if (!session) return;
  if (shown?.unsure) return showRecoveryStatus('recovery.unsure');
  void acknowledgeRecovery(profile.id).catch(() => {});
  if (shown) {
    showRecoveryStatus(profile.recovery && profile.recoveryNotice !== 'lost' ? 'recovery.discarded' : 'recovery.discardedNone');
  }
});

async function issueRecoveryCode(worker, item, password) {
  const check = password.slice();
  try {
    const { code, envelope, header } = await worker.call('prepareRecoveryReset', password, item.header);
    // Prove that the password opens the new header before anything can depend on it.
    await worker.call('verifyPassword', check, header);
    return { code, replacement: { worker, item, envelope, header } };
  } finally {
    if (password.byteLength) password.fill(0);
    if (check.byteLength) check.fill(0);
  }
}

el('recovery-reset-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    if (!worker || maintenance || replacementCode) return;
    const current = async () => {
      const item = profile;
      if (item.cloud || item.linking) requireCloudAccount(item, user);
      if (item.linking && !item.cloud) throw new VaultUiError('error.cloudMismatch');
      const fresh = await freshUnlockProfile(item.id, true);
      if (session !== worker || !el('recovery-reset-dialog').open) return;
      if (!sameUnlockState(item, fresh)) throw new VaultUiError('vault.credentialsChanged');
      return item;
    };
    if (!await current()) return;
    const password = await askMaster();
    if (!password) return;
    // Another device can change the vault while the question is open.
    let item;
    try { item = await current(); } finally { if (!item) password.fill(0); }
    if (!item) return;
    const { code, replacement } = await issueRecoveryCode(worker, item, password);
    if (session === worker && el('recovery-reset-dialog').open) await showRecoveryCode(replacement, code);
  }, event.submitter);
};

// A cut connection can leave a request without any answer, so waiting has a limit.
const answerWithin = (request, ms) => Promise.race([request, new Promise((_, reject) => {
  setTimeout(() => reject(new VaultUiError('recovery.unsure')), ms);
})]);

// Returns only when the server has the new code. Otherwise the error says what is known about it.
async function turnOnSharedCode(account, { item, header, envelope }) {
  try {
    await answerWithin(connection.rotateHeader(vaultPlace(account.uid, item), item.header, header, envelope), 20_000);
  } catch (error) {
    // The server answered that another device changed the vault first.
    if (error.key === 'error.cloudMismatch') throw new VaultUiError('recovery.conflict');
    // The change may have arrived even though the reply did not.
    const remote = await answerWithin(connection.getVault(vaultPlace(account.uid, item)), 10_000).catch(() => undefined);
    if (sameHeader(remote?.header, header)) return;
    const unchanged = sameHeader(remote?.header, item.header);
    // A save that is still running can arrive after this check.
    if (!remote || unchanged && error.key === 'recovery.unsure') throw new VaultUiError('recovery.unsure');
    throw new VaultUiError(unchanged ? 'recovery.notSaved' : 'recovery.conflict');
  }
}

el('recovery-confirm').onclick = () => void action(el('recovery-reset-form'), async () => {
  const account = user;
  if (!session || maintenance || replacementCode?.worker !== session) return;
  const replacement = replacementCode;
  const { worker, item, envelope, header } = replacement;
  if (item.cloud) requireCloudAccount(item, account);
  maintenance = worker;
  setSavingRecovery(true);
  try {
    if (item.cloud) {
      await updateShownCode(item.id, () => ({ nonce: envelope.nonce, state: 'saving' }));
      await turnOnSharedCode(account, replacement);
    }
    const updated = await store.updateProfile(item.id, current => {
      if (sameHeader(current.header, header)) return {};
      if (!sameUnlockState(current, item) || current.cloud !== item.cloud || current.linking) {
        throw new VaultUiError('error.cloudMismatch');
      }
      return completedRotationPatch(header, envelope);
    }).catch(error => {
      if (!item.cloud) throw error;
      // The server already uses the new code, so this device follows it at the next unlock.
      if (session === worker) lock('recovery.retired');
    });
    if (!updated) return;
    void removeVaultPasskey(item.passkey, item.id).catch(() => {});
    credentialChanges?.postMessage(item.id);
    if (session !== worker) return;
    profile = updated;
    replacementCode = undefined;
    await reloadProfiles();
    el('recovery-reset-dialog').close();
    message('recovery.retired');
  } catch (error) {
    replacement.unsure = error.key === 'recovery.unsure';
    if (error.key === 'recovery.notSaved') {
      await updateShownCode(item.id, shown => shown && { ...shown, state: 'shown' }).catch(() => {});
    }
    // Another device changed the vault first, so this code was never turned on.
    if (error.key === 'recovery.conflict' && session === worker) lock(error.key);
    throw error;
  } finally {
    if (maintenance === worker) maintenance = undefined;
    setSavingRecovery(false);
    if (session === worker) void runSync();
    else void reconcileVaultHeaders(account).catch(() => {});
  }
}, el('recovery-confirm'));

bindRecoveryInput(el('recover-form').elements.code);
el('recover-vault').onclick = () => {
  el('recover-form').reset();
  el('recover-dialog').showModal();
};
el('recover-dialog').addEventListener('close', () => el('recover-form').reset());
el('recover-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const id = selectedId;
    const ticket = generation;
    if (!id) return;
    const owner = requireAccess();
    const item = await freshUnlockProfile(id, true);
    if (ticket !== generation || id !== selectedId || !el('recover-dialog').open) return;
    if (!item.recovery || item.rotation) {
      el('recover-dialog').close();
      await reloadProfiles();
      throw new VaultUiError('vault.credentialsChanged');
    }
    if (form.elements.password.value !== form.elements.confirm.value) throw new VaultUiError('error.masterMismatch');
    if (item.cloud || item.linking) requireCloudAccount(item, user);
    if (item.linking && !item.cloud) throw new VaultUiError('error.cloudMismatch');
    const code = encoder.encode(form.elements.code.value);
    const password = encoder.encode(form.elements.password.value);
    const copies = [password.slice(), password.slice()];
    form.reset();
    const worker = new CryptoSession();
    try {
      const header = await attemptUnlock(item.header.vaultId, 'recovery',
        () => worker.call('recoverHeader', code, password, item.header, item.recovery));
      if (ticket !== generation || !el('recover-dialog').open) return;
      let next = await store.updateProfile(item.id, current => {
        if (!sameUnlockState(current, item)) throw new VaultUiError('error.cloudMismatch');
        // The used code works until its replacement is saved, so keep asking for one.
        return { recoveryNotice: 'used', shownCode: undefined, ...(item.cloud ? { rotation: header } : { header, passkey: undefined }) };
      });
      if (next.rotation) next = await completeRotation(next, user);
      else credentialChanges?.postMessage(item.id);
      await removeVaultPasskey(item.passkey, item.id).catch(() => {});
      await reloadProfiles();
      await worker.call('unlock', copies[0], next.header);
      next = await prepareOpenedVault(worker, next, owner, ticket);
      const { code: replacementText, replacement } = await issueRecoveryCode(worker, next, copies[1]);
      if (ticket !== generation || session) return;
      el('recover-dialog').close();
      lastActivity = 0;
      activate(worker, next);
      await showRecoveryCode(replacement, replacementText);
      await refresh();
      void runSync();
    } finally {
      for (const bytes of [password, code, ...copies]) if (bytes.byteLength) bytes.fill(0);
      if (session !== worker) await worker.close();
    }
  }, event.submitter);
};

el('recovery-copy').onclick = () => void copyRecoveryCode();
bindCopy(el('recovery-code'), () => void copyRecoveryCode());

let encryptedImportText = '';
let importFileRequest = 0;

function resetEncryptedImport() {
  encryptedImportText = '';
  const input = el('import-backup-password');
  input.value = '';
  input.disabled = true;
  input.required = false;
  el('import-backup-password-field').hidden = true;
  el('import-format-field').hidden = false;
}

function openImportPage() {
  if (session) el(layout.wide() ? 'import-places' : 'import-data').showModal();
}

const importApps = new Map([...IMPORT_BROWSERS, ...IMPORT_MANAGERS]);
let importApp = '';
function appChoice(id, name) {
  const control = button('', () => {
    for (const menu of ['import-browsers', 'import-managers']) el(menu).close();
    openImportApp(id);
  });
  const picture = node('img');
  picture.src = new URL(`./app-${id}.svg`, import.meta.url).href;
  picture.alt = '';
  const label = node('span', name ?? t(`import.${id}`));
  if (!name) label.dataset.i18n = `import.${id}`;
  control.append(picture, label);
  return control;
}
for (const [menu, group, apps] of [['import-browsers', 'browsers', IMPORT_BROWSERS], ['import-managers', 'managers', IMPORT_MANAGERS]]) {
  const choices = () => apps.map(([id, name]) => appChoice(id, name));
  el(menu).querySelector('.sheet-group').append(...choices());
  el('import-places').querySelector(`[data-import-group=${group}]`).append(...choices());
}
el('import-places').querySelector('[data-import-group=others]').append(appChoice('spreadsheet'), appChoice('backup'));

/** Text with stars around the names to look for: every second part is bold. */
const marked = text => text.split('*').map((part, at) => node(at % 2 ? 'b' : 'span', part));

/** How to get the file of one app, and the place to drop it. */
function openImportApp(id) {
  if (!session) return;
  importApp = id;
  renderImportApp();
  el('import-file-page').querySelector('.form-message').textContent = '';
  el('import-file-page').showModal();
}
function renderImportApp() {
  if (!importApp) return;
  const name = importApps.get(importApp);
  el('import-file-title').textContent = name ? t('import.moveFrom', { app: name }) : t(`import.move.${importApp}`);
  const steps = importApp === 'backup' ? ['import.from.backup', 'import.dropBackup']
    : [...(importApp === 'spreadsheet' ? ['import.template', 'import.fillTemplate'] : [`import.from.${importApp}`]), 'import.dropFile', 'import.deleteFile'];
  el('import-file-steps').replaceChildren(...steps.map(key => {
    const item = node('li');
    if (key === 'import.template') {
      const [before, link, after] = t(key).split('*');
      item.append(before, button(link, saveTemplate, 'link'), after);
    } else item.append(...marked(t(key)));
    return item;
  }));
  el('import-drop-text').replaceChildren(...marked(t('import.dropHere')));
  el('import-step-count').textContent = t('import.stepCount', { step: number(1), count: number(2) });
}
const saveTemplate = () => void action(null, () => saveFile('hirzpass-template.csv', new TextEncoder().encode('\uFEFF' + CSV_TEMPLATE), 'text/csv'));
el('import-drop').onclick = () => takeImportFile();
/** Opens the page that reads the file: with the dropped file, or after a file is chosen. */
function takeImportFile(files) {
  el('import-passwords-format').value = importApp === 'keeper' ? 'keeper-csv' : 'auto';
  const input = el('import-passwords-file');
  if (!files) {
    input.value = '';
    return void input.click();
  }
  if (files.length !== 1) {
    el('import-file-page').querySelector('.form-message').textContent = t('import.oneFile');
    return;
  }
  input.files = files;
  input.dispatchEvent(new Event('change'));
}
// A file that misses the marked place must not open in the window instead of the app.
for (const kind of ['dragover', 'drop']) {
  el('import-file-page').addEventListener(kind, event => {
    event.preventDefault();
    const inside = Boolean(event.target.closest('#import-drop'));
    el('import-drop').classList.toggle('over', kind === 'dragover' && inside);
    if (kind === 'dragover') event.dataTransfer.dropEffect = inside ? 'copy' : 'none';
    else if (inside && event.dataTransfer.files.length) takeImportFile(event.dataTransfer.files);
  });
}
el('import-file-page').addEventListener('dragleave', () => el('import-drop').classList.remove('over'));
el('empty-import').onclick = openImportPage;

const IMPORT_STEPS = {
  chrome: ['settings', 'manager', 'export', 'save', 'upload', 'delete'],
  other: ['csv', 'upload', 'delete'],
};
function openImportGuide(source, title = `import.${source}`) {
  if (!session) return;
  const guide = el('import-guide');
  const chrome = source === 'chrome';
  el('import-guide-title').textContent = t(title);
  for (const part of guide.querySelectorAll('[data-import-source]')) part.hidden = part.dataset.importSource !== source;
  el('import-steps').replaceChildren(...IMPORT_STEPS[source].map(step => {
    const line = node('span');
    // Stars mark the names to look for: every second part.
    line.append(...t(`import.step.${step}`).split('*').map((text, at) => node(at % 2 ? 'b' : 'span', text)));
    const item = node('li');
    item.append(line);
    return item;
  }));
  el('import-upload').className = chrome ? 'side-button' : 'main-button';
  // A web page cannot open another browser.
  el('import-open-chrome').hidden = !chrome || !(android || desktop);
  guide.querySelector('.form-message').textContent = '';
  guide.showModal();
}
for (const control of document.querySelectorAll('[data-import-from]')) {
  control.onclick = () => openImportGuide(control.dataset.importFrom);
}
el('import-open-chrome').onclick = async () => {
  const opened = desktop ? await invoke('open_chrome').then(() => true, () => false)
    : (await devicePlugin.openAutofillBrowser({ browser: 'chrome' }).catch(() => ({}))).opened;
  if (!opened) el('import-guide').querySelector('.form-message').textContent = t('autofill.browserUnavailable');
};
el('import-upload').onclick = () => { importApp = ''; takeImportFile(); };

function closeImport() {
  for (const id of ['import-passwords-dialog', 'import-guide', 'import-data', 'import-file-page', 'import-places']) el(id).close();
}

/** Opens the page that reads the file and shows what is in it. */
function openImportFile() {
  if (!session || el('import-passwords-dialog').open) return;
  el('import-passwords-dialog').showModal();
}

function renderExternalImportPreview(skippedUnsupported = 0) {
  const list = el('import-preview-list');
  const preview = el('import-preview');
  const confirm = el('import-confirm-btn');
  list.replaceChildren();
  const total = pendingImportEntries.length;
  if (!total) {
    preview.hidden = true;
    confirm.hidden = true;
    el('import-summary').textContent = '';
    return;
  }
  const duplicates = pendingImportEntries.filter(entry => Boolean(entry.duplicateOf)).length;
  const fresh = total - duplicates;
  const parts = [t('import.summary', { total: number(total), fresh: number(fresh), duplicates: number(duplicates) })];
  if (skippedUnsupported > 0) parts.push(t('import.skippedUnsupported', { count: number(skippedUnsupported) }));
  el('import-summary').textContent = parts.join(' ');
  for (const entry of pendingImportEntries) {
    const rowEl = node('div', '', 'import-preview-row');
    const info = node('div', '', 'import-preview-info');
    const title = node('strong', entry.item.title);
    title.dir = 'auto';
    const subParts = [entry.item.username, entry.item.url, entry.item.folderName].filter(Boolean);
    const sub = node('small', subParts.join(' · ') || t(`item.${entry.item.type}`), 'muted');
    sub.dir = 'auto';
    info.append(title, sub);
    const controls = node('div', '', 'import-preview-controls');
    const badge = node('span', t(entry.duplicateOf ? 'import.duplicateBadge' : 'import.newBadge'),
      `import-badge ${entry.duplicateOf ? 'import-badge-dup' : 'import-badge-new'}`);
    controls.append(badge);
    if (entry.duplicateOf) {
      const select = node('select');
      select.setAttribute('aria-label', entry.item.title);
      for (const [val, labelKey] of [
        ['skip', 'import.actionSkip'],
        ['update', 'import.actionUpdate'],
        ['create', 'import.actionCreate'],
      ]) {
        select.append(new Option(t(labelKey), val));
      }
      select.value = entry.resolution;
      select.onchange = () => { entry.resolution = select.value; };
      controls.append(select);
    }
    rowEl.append(info, controls);
    list.append(rowEl);
  }
  preview.hidden = false;
  confirm.hidden = false;
}

async function parseSelectedImportFile() {
  const request = ++importFileRequest;
  resetEncryptedImport();
  const form = el('import-passwords-form');
  const feedback = form.querySelector('.form-message');
  feedback.textContent = '';
  const file = el('import-passwords-file').files?.[0];
  clearParsedImports(pendingImportEntries);
  el('import-preview-list').replaceChildren();
  el('import-preview').hidden = true;
  el('import-confirm-btn').hidden = true;
  if (!file) return;
  if (file.size > 128 * 1024 * 1024) {
    feedback.textContent = t('error.backupTooLarge');
    return;
  }
  const worker = session;
  let text = '';
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    text = decodeImportBytes(bytes);
    bytes.fill(0);
    if (session !== worker || request !== importFileRequest || !el('import-passwords-dialog').open) return;
    // Detection only selects the UI; the crypto worker authenticates the backup.
    let backup;
    try { backup = JSON.parse(text); } catch { /* CSV is parsed below. */ }
    if (backup?.header && Array.isArray(backup.records) && backup.nonce && backup.tag) {
      encryptedImportText = text;
      el('import-backup-password-field').hidden = false;
      el('import-format-field').hidden = true;
      const input = el('import-backup-password');
      input.disabled = false;
      input.required = true;
      el('import-confirm-btn').hidden = false;
      input.focus();
      return;
    }
    if (file.size > MAX_IMPORT_FILE_BYTES) throw new VaultUiError('import.fileTooLarge');
    const format = el('import-passwords-format').value;
    const parsed = parseImportFile(text, { fileName: file.name, format });
    text = '';
    if (!parsed.items.length) {
      feedback.textContent = t('import.previewEmpty');
      return;
    }
    pendingImportEntries = detectImportDuplicates(parsed.items, rows, el('import-duplicate-policy').value);
    renderExternalImportPreview(parsed.skippedUnsupported);
  } catch (error) {
    clearParsedImports(pendingImportEntries);
    feedback.textContent = t(errorKey(error, 'import.invalidFile'));
  } finally {
    bytes?.fill(0);
    text = '';
  }
}

el('import-passwords-file').onchange = () => {
  if (!el('import-passwords-file').files?.length) return;
  openImportFile();
  void parseSelectedImportFile();
};
el('import-passwords-format').onchange = () => {
  if (el('import-passwords-file').files?.length) void parseSelectedImportFile();
};
el('import-duplicate-policy').onchange = () => {
  const policy = el('import-duplicate-policy').value;
  const selects = el('import-preview-list').querySelectorAll('select');
  let selectIdx = 0;
  for (const entry of pendingImportEntries) {
    if (entry.duplicateOf) {
      entry.resolution = policy;
      if (selects[selectIdx]) selects[selectIdx].value = policy;
      selectIdx++;
    }
  }
};

el('import-passwords-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    const item = profile;
    if (!worker || !item) return;
    if (encryptedImportText) {
      const input = el('import-backup-password');
      const password = encoder.encode(input.value);
      input.value = '';
      try {
        const records = await worker.call('importItems', password, encryptedImportText);
        if (session !== worker || profile?.id !== item.id) return;
        if (records.length) await store.append(item.id, records);
        if (session !== worker) return;
        closeImport();
        await refresh();
        message('settings.itemsImported');
        void runSync();
      } finally {
        password.fill(0);
      }
      return;
    }
    if (!pendingImportEntries.length) return;
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let committed = false;
    try {
      const folderMap = new Map(rows
        .filter(row => row.info?.type === 'folder' && !row.info.trashed)
        .map(row => [row.info.title.trim().toLowerCase(), row.id]));
      const latestEnvelopes = new Map();
      const toAppend = [];
      const resolveFolderId = async folderName => {
        const clean = folderName?.trim();
        if (!clean) return '';
        const key = clean.toLowerCase();
        if (folderMap.has(key)) return folderMap.get(key);
        const folderId = await worker.call('id');
        if (session !== worker) throw new VaultUiError('error.locked');
        const envelope = await worker.call('seal', folderId, 1, {
          type: 'folder',
          title: clean,
          modifiedAt: Date.now(),
        });
        toAppend.push({ id: folderId, envelope });
        folderMap.set(key, folderId);
        return folderId;
      };

      for (const entry of pendingImportEntries) {
        if (session !== worker) return;
        if (entry.resolution === 'skip') {
          skipped++;
          continue;
        }
        const incoming = entry.item;
        let totp = incoming.totp || '';
        if (totp) {
          try { parseTotp(totp); } catch { totp = ''; }
        }
        const folderId = await resolveFolderId(incoming.folderName);
        if (session !== worker) return;
        const now = Date.now();

        if (entry.resolution === 'update' && entry.duplicateOf) {
          const targetRow = entry.duplicateOf;
          const baseEnvelope = latestEnvelopes.get(targetRow.id) ?? targetRow.envelope;
          const existing = await worker.call('open', targetRow.id, baseEnvelope);
          if (session !== worker) return;
          if (existing && !existing.trashed) {
            const passwordChanged = existing.type === 'password' && existing.password !== incoming.password;
            const merged = {
              ...existing,
              title: incoming.title || existing.title,
              favorite: Boolean(existing.favorite || incoming.favorite),
              folderId: folderId || existing.folderId || '',
              notes: incoming.notes || existing.notes || '',
              modifiedAt: now,
              ...(existing.type === 'password' ? {
                username: incoming.username || existing.username || '',
                password: incoming.password,
                url: incoming.url || existing.url || '',
                websites: incoming.websites?.length ? incoming.websites : (existing.websites ?? []),
                totp: totp || existing.totp || '',
                passwordChangedAt: passwordChanged ? Math.min(incoming.passwordChangedAt || now, now) : existing.passwordChangedAt,
                lastUpdatedByEmail: passwordChanged ? (user?.email || '') : (existing.lastUpdatedByEmail || user?.email || ''),
                passwordHistory: appendPasswordHistory(
                  existing.password,
                  existing.passwordHistory,
                  incoming.password,
                  existing.passwordChangedAt || existing.modifiedAt || now,
                  user?.email || '',
                ),
              } : {}),
              ...(existing.type === 'card' ? {
                cardholder: incoming.cardholder || existing.cardholder || '',
                cardNumber: incoming.cardNumber || existing.cardNumber || '',
                expiry: incoming.expiry || existing.expiry || '',
                cardCode: incoming.cardCode || existing.cardCode || '',
              } : {}),
            };
            const envelope = await worker.call('seal', targetRow.id, baseEnvelope.revision + 1, merged);
            if (session !== worker) return;
            await store.commit(item.id, targetRow.id, baseEnvelope, envelope);
            latestEnvelopes.set(targetRow.id, envelope);
            if (passwordChanged) breachedAccounts.delete(targetRow.id);
            updated++;
            continue;
          }
        }

        const recordId = await worker.call('id');
        if (session !== worker) return;
        const recordPayload = {
          type: incoming.type,
          title: incoming.title,
          favorite: Boolean(incoming.favorite),
          folderId,
          notes: incoming.notes || '',
          modifiedAt: now,
          ...(incoming.type === 'password' ? {
            username: incoming.username || '',
            password: incoming.password || '',
            url: incoming.url || '',
            websites: incoming.websites ?? [],
            totp,
            passwordChangedAt: incoming.password ? Math.min(incoming.passwordChangedAt || now, now) : 0,
            passwordHistory: [],
          } : {}),
          ...(incoming.type === 'card' ? {
            cardholder: incoming.cardholder || '',
            cardNumber: incoming.cardNumber || '',
            expiry: incoming.expiry || '',
            cardCode: incoming.cardCode || '',
          } : {}),
        };
        const envelope = await worker.call('seal', recordId, 1, recordPayload);
        if (session !== worker) return;
        toAppend.push({ id: recordId, envelope });
        imported++;
      }

      if (toAppend.length) {
        if (session !== worker) return;
        await store.append(item.id, toAppend);
      }
      committed = true;
      if (session !== worker) return;
      closeImport();
      await refresh();
      message();
      notice.textContent = t('import.done', {
        imported: number(imported),
        updated: number(updated),
        skipped: number(skipped),
      });
      notice.hidden = false;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => message(), 5000);
      void runSync();
    } finally {
      if (committed) {
        clearParsedImports(pendingImportEntries);
        el('import-passwords-file').value = '';
        el('import-preview-list').replaceChildren();
      }
    }
  }, el('import-confirm-btn'));
};

function renderBreachResults(compromised) {
  const results = el('breach-results');
  const status = el('breach-status');
  results.replaceChildren();
  if (!compromised.length) {
    status.textContent = t('breach.safe');
    return;
  }
  status.textContent = t('breach.found', { count: number(compromised.length) });
  status.className = 'breach-alert';
  const list = node('ul', '', 'form-card');
  for (const item of compromised) {
    const row = rows.find(entry => entry.id === item.id);
    const username = preference('hideIdentifiers') === 'true' ? '' : item.username;
    const exposures = t('breach.exposures', { count: number(item.count) });
    list.append(findingRow(row, item.title, [username, exposures], () => {
      const dialog = el('breach-scanner');
      const { scrollTop } = dialog;
      if (!row) dialog.close();
      else void openRecordView(row, true, { dialog, reopen: () => { openBreachScanner(); dialog.scrollTop = scrollTop; } });
    }));
  }
  results.replaceChildren(list);
}

function openBreachScanner() {
  if (!session) return;
  const dialog = el('breach-scanner');
  const status = el('breach-status');
  status.className = 'muted';
  const cached = breachedAccounts.size > 0
    ? [...breachedAccounts.entries()]
      .map(([id, count]) => {
        const row = rows.find(entry => entry.id === id && !entry.info?.trashed);
        return row ? { id, title: row.info.title, username: row.info.username, count } : null;
      })
      .filter(Boolean)
    : [];
  if (cached.length > 0) {
    renderBreachResults(cached);
  } else {
    status.textContent = '';
    el('breach-results').replaceChildren();
  }
  dialog.showModal();
}

el('breach-scan-btn').onclick = () => {
  const worker = session;
  const btn = el('breach-scan-btn');
  const status = el('breach-status');
  const results = el('breach-results');
  if (!worker || btn.disabled) return;
  void (async () => {
    btn.disabled = true;
    status.className = 'muted';
    results.replaceChildren();
    try {
      if (!navigator.onLine) {
        status.textContent = t('breach.offline');
        return;
      }
      const passwordRows = rows
        .filter(row => row.info?.type === 'password' && !row.info.trashed && !row.conflict)
        .map(({ id, envelope }) => ({ id, envelope }));
      const { prefixes, checkedCount } = await worker.call('hibpPrefixes', passwordRows);
      if (session !== worker || !el('breach-scanner').open) return;
      if (!checkedCount) {
        status.textContent = t('breach.noPasswords');
        return;
      }
      status.textContent = t('breach.scanning', { count: number(checkedCount) });
      const prefixResponses = Object.create(null);
      const queue = [...prefixes];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const prefix = queue.shift();
          if (!prefix || session !== worker) return;
          prefixResponses[prefix] = await fetchHibpRange(prefix);
        }
      });
      await Promise.all(workers);
      if (session !== worker || !el('breach-scanner').open) return;
      const compromised = await worker.call('hibpMatch', passwordRows, prefixResponses);
      if (session !== worker || !el('breach-scanner').open) return;
      breachedAccounts = new Map(compromised.map(entry => [entry.id, entry.count]));
      renderBreachResults(compromised);
      if (recordViewRow && !recordViewRow.info?.trashed) {
        await openRecordView(recordViewRow, false);
      }
    } catch {
      if (session === worker && el('breach-scanner').open) {
        status.className = 'form-message';
        status.textContent = t('breach.failed');
      }
    } finally {
      btn.disabled = false;
    }
  })();
};

function openVerifyBackup() {
  if (!session) return;
  const form = el('verify-backup-form');
  form.reset();
  const result = el('verify-backup-result');
  result.textContent = '';
  result.classList.remove('verify-ok');
  el('verify-backup-dialog').showModal();
}

el('verify-backup-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    const item = profile;
    if (!worker || !item) return;
    const resultEl = el('verify-backup-result');
    resultEl.textContent = '';
    resultEl.classList.remove('verify-ok');
    const file = form.elements.backup.files?.[0];
    if (!file) return;
    if (file.size > 128 * 1024 * 1024) throw new VaultUiError('error.backupTooLarge');
    const input = form.elements.password;
    const password = encoder.encode(input.value);
    input.value = '';
    try {
      const json = await file.text();
      if (session !== worker || !el('verify-backup-dialog').open) return;
      const verification = await worker.call('verifyBackup', password, json, item.header.vaultId);
      if (session !== worker || !el('verify-backup-dialog').open) return;
      resultEl.classList.add('verify-ok');
      resultEl.textContent = t(
        verification.sameVault ? 'backup.verifySuccessSame' : 'backup.verifySuccessOther',
        {
          records: number(verification.recordCount),
          trashed: number(verification.trashedCount),
        },
      );
    } finally {
      if (password.byteLength) password.fill(0);
    }
  });
};

// --- Documents & Shared Items Workspace Controls ---
el('documents-empty-add').onclick = () => el('choose-document').showModal();
for (const kind of ['password', 'note', 'card', 'folder', 'contact']) {
  el(`${kind}-empty-add`).onclick = () => void openEditor(undefined, kind);
}
el('password-empty-import').onclick = openImportPage;
if (desktop || android) el('passkey-empty-more').onclick = websiteLink(el('passkey-empty-more')).onclick;
el('shared-import-btn').onclick = () => openShareImportDialog();
el('shared-empty-import').onclick = el('shared-empty-receive').onclick = () => openShareImportDialog();
// The empty Shared Items page of a phone has no button, so the first shared item is received from the list of new items.
el('create-receive').onclick = () => { el('create-item').close(); openShareImportDialog(); };
for (const btn of el('shared-filters').querySelectorAll('[data-shared-filter]')) {
  btn.onclick = () => {
    sharedFilter = btn.dataset.sharedFilter;
    renderRows();
  };
}

// --- Editor Extra Capabilities ---


el('editor-attach-file').onclick = () => {
  if (!session) return;
  if (draft) {
    void openAttachmentsDialog(draft);
    return;
  }
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.onchange = () => {
    const file = picker.files?.[0];
    if (file) addEditorFile(file);
  };
  markFilePickerPending();
  picker.click();
};

/** Keep a chosen or dropped file with the open form. A saved item takes it at once, as its files page does. */
function addEditorFile(file) {
  if (file.size > MAX_ATTACHMENT_BYTES) { message('attach.tooLarge'); return; }
  if (pendingEditorFiles.length >= MAX_ATTACHMENTS_PER_ITEM) { message('attach.tooMany'); return; }
  const total = pendingEditorFiles.reduce((sum, f) => sum + f.size, 0) + file.size;
  if (total > MAX_ITEM_ATTACHMENTS_BYTES) { message('attach.totalTooLarge'); return; }
  pendingEditorFiles.push(file);
  renderEditorAttachmentsList(draftItem?.attachments ?? []);
}
// Only the marked place takes a file. Beside it nothing happens, and the browser does not open the file.
for (const kind of ['dragover', 'drop']) {
  el('editor').addEventListener(kind, event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const inside = layout.wide() && Boolean(event.target.closest('#editor-attach-file'));
    el('editor-attach-file').classList.toggle('over', kind === 'dragover' && inside);
    if (kind === 'dragover') event.dataTransfer.dropEffect = inside ? 'copy' : 'none';
    else if (inside && session && event.dataTransfer.files[0]) {
      if (draft) void attachToSavedItem(draft, event.dataTransfer.files[0]);
      else addEditorFile(event.dataTransfer.files[0]);
    }
  });
}
el('editor').addEventListener('dragleave', () => el('editor-attach-file').classList.remove('over'));

el('editor-scan-note').onclick = () => {
  markFilePickerPending();
  el('editor-scan-file').click();
};
el('editor-scan-file').onchange = async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  const dialog = el('editor');
  const worker = session;
  const scan = new AbortController();
  const cancelScan = () => scan.abort();
  dialog.addEventListener('close', cancelScan, { once: true });
  const active = () => session === worker && dialog.open && !scan.signal.aborted;
  try {
    let extracted = '';
    if (file.type === 'text/plain' || file.name.toLowerCase().endsWith('.txt')) {
      extracted = (await file.text()).slice(0, 4096);
    } else if (file.type.startsWith('image/')) {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const { default: jsQR } = await import('jsqr');
      const code = jsQR(imageData.data, imageData.width, imageData.height);
      extracted = code?.data?.slice(0, 4096) ?? '';
    }
    if (!active()) return;
    if (!extracted) { message('editor.scanEmpty'); return; }
    const existing = editor.elements.notes.value;
    editor.elements.notes.value = existing ? `${existing}\n${extracted}` : extracted;
    resizeEditorNote();
    message('editor.scanSuccess');
  } catch {
    if (active()) message('editor.scanEmpty');
  } finally {
    dialog.removeEventListener('close', cancelScan);
  }
};

function detectCardNetwork(digits) {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'American Express';
  if (/^6(?:011|5)/.test(digits)) return 'Discover';
  return 'Card';
}

function passesLuhn(digits) {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

editor.elements.cardNumber.addEventListener('change', () => {
  const digits = editor.elements.cardNumber.value.replace(/\D/g, '');
  const status = el('editor-card-check-status');
  status.hidden = !digits;
  if (passesLuhn(digits)) {
    status.textContent = t('editor.cardValid', { network: detectCardNetwork(digits) });
  } else {
    status.textContent = t('editor.cardInvalid');
  }
});

el('editor-generate-identity').onclick = () => {
  for (const [field, value] of Object.entries(generateContactIdentity())) editor.elements[field].value = value;
  message('editor.identityGenerated');
};

// --- Zero-Knowledge Item Sharing ---
/** One item, or on a phone all the selected ones. Every item gets a share of its own. */
async function openShareDialog(row, others = []) {
  if (!session || !row) return;
  const all = [row, ...others];
  const canShare = item => SHAREABLE_TYPES.has(item.info?.type ?? 'password');
  const several = all.length > 1;
  shareJob = { rows: several ? all.filter(canShare) : all, several };
  const form = el('share-form');
  form.reset();
  form.querySelector('.form-message').textContent = '';
  el('share-output').hidden = true;
  el('share-package-text').value = '';
  el('share-key-text').value = '';
  el('share-key-box').hidden = true;
  el('share-results').hidden = true;
  el('share-results').replaceChildren();
  for (const [id, key] of [['share-dialog-title', several ? 'shared.shareManyTitle' : 'shared.shareTitle'],
    ['share-help', several ? 'shared.shareManyHelp' : 'shared.shareHelp']]) {
    el(id).dataset.i18n = key;
    el(id).textContent = t(key);
  }
  setShareFields(true);
  el('share-submit').hidden = !shareJob.rows.length;
  const names = list => new Intl.ListFormat(language()).format(list.map(item => `\u2068${item.info.title}\u2069`));
  const passkeys = shareJob.rows.filter(item => item.info?.hasSiteKey);
  const leftOut = several ? all.filter(item => !canShare(item)) : [];
  el('share-passkeys').hidden = layout.wide() || !passkeys.length;
  el('share-passkeys').textContent = passkeys.length ? t('shared.passkeyNote', { names: names(passkeys) }) : '';
  el('share-left-out').hidden = !leftOut.length;
  el('share-left-out').textContent = leftOut.length ? t('shared.leftOut', { names: names(leftOut) }) : '';
  showShareSummary();
  el('share-dialog').showModal();
}

function setShareFields(enabled) {
  for (const name of ['recipientEmail', 'permission', 'expiresDays', 'passcode']) {
    el('share-form').elements[name].disabled = !enabled;
  }
}

/** Who gets it and how many items. The laptop keeps its form as it is. */
function showShareSummary() {
  const summary = el('share-summary');
  summary.hidden = layout.wide() || !shareJob?.rows.length;
  if (summary.hidden) return;
  const email = el('share-form').elements.recipientEmail.value.trim();
  const items = folderCountLabel(shareJob.rows.length);
  summary.textContent = email ? t('shared.summary', { items, email: `\u2068${email}\u2069` }) : items;
}
el('share-form').elements.recipientEmail.addEventListener('input', showShareSummary);

/** Makes one share of one item, with its own id and its own encryption. Gives nothing if the vault was locked meanwhile. */
async function shareItem(worker, item, id, { recipientEmail, permission, days, passcode }) {
  const row = rows.find(current => current.id === id);
  if (!row) throw new VaultUiError('error.recordChanged');
  const source = await worker.call('open', row.id, row.envelope);
  if (session !== worker || !source || !SHAREABLE_TYPES.has(source.type)) {
    throw new VaultUiError('error.unsupportedAccount');
  }
  const shareId = await worker.call('id');
  const now = Date.now();
  const expiresAt = days > 0 ? now + days * 24 * 60 * 60 * 1000 : 0;
  const senderEmail = user?.email || profile?.name || '';
  const result = await createSharePackage(source, {
    shareId,
    senderEmail,
    recipientEmail,
    permission,
    expiresAt,
    createdAt: now,
    passcode,
  });
  if (session !== worker) return;

  const nextSharedWith = [
    ...(source.sharedWith ?? []),
    { shareId, recipientEmail, permission, status: 'active', expiresAt, createdAt: now },
  ];
  const updatedEnvelope = await worker.call('seal', row.id, row.envelope.revision + 1, {
    ...source,
    sharedWith: nextSharedWith,
    modifiedAt: now,
  });
  if (session !== worker) return;
  await store.commit(item.id, row.id, row.envelope, updatedEnvelope);

  const shareRecordId = await worker.call('id');
  const shareRecordEnvelope = await worker.call('seal', shareRecordId, 1, {
    type: 'sharedItem',
    title: source.title,
    direction: 'outgoing',
    sourceRecordId: row.id,
    sourceType: source.type,
    shareId,
    senderEmail,
    recipientEmail,
    permission,
    status: 'active',
    expiresAt,
    createdAt: now,
    modifiedAt: now,
    payload: { type: source.type, title: source.title, username: source.username || '', url: source.url || '' },
  });
  if (session !== worker) return;
  await store.append(item.id, [{ id: shareRecordId, envelope: shareRecordEnvelope }]);
  return result;
}

/** Shares the items one after another. One that fails does not stop the others. */
async function shareSeveral(job, worker, item, targets) {
  for (const row of targets) {
    if (session !== worker || shareJob !== job) break;
    try {
      const result = await shareItem(worker, item, row.id, job.options);
      if (!result) return;
      job.results.set(row.id, result);
    } catch (error) {
      if (session !== worker) return;
      job.results.set(row.id, { failed: errorKey(error) });
    }
  }
  if (session !== worker) return;
  if (shareJob === job) showShareResults(job, worker, item);
  if (selectingItems() && job.rows.every(row => job.results.has(row.id) && !job.results.get(row.id).failed)) stopSelecting();
  await refresh();
  void runSync();
}

function showShareResults(job, worker, item) {
  el('share-results').hidden = false;
  el('share-results').replaceChildren(...job.rows.filter(row => job.results.has(row.id)).map(row => {
    const { failed, packageText, shareKey } = job.results.get(row.id);
    const line = node('div', '', 'access-row');
    const words = node('div');
    words.append(node('bdi', row.info.title), node('p', failed ? t('shared.itemFailed', { reason: t(failed) }) : t('shared.itemReady')));
    const actions = node('div', '', 'access-actions');
    const add = (key, run) => {
      const control = button(t(key), run, 'side-button');
      control.setAttribute('aria-label', `${t(key)}: ${row.info.title}`);
      actions.append(control);
      return control;
    };
    const copy = text => { if (session) void copySecret(session, Promise.resolve(text), 'item.copied'); };
    if (failed) {
      const again = add('shared.tryAgain', () => void action(el('share-form'), () => shareSeveral(job, worker, item, [row]), again));
    } else {
      add('shared.copyPackage', () => copy(packageText));
      if (shareKey) add('shared.copyKey', () => copy(shareKey));
    }
    line.append(words, actions);
    return line;
  }));
}

el('share-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    const item = profile;
    const job = shareJob;
    if (!worker || !item || !job?.rows.length || job.results) return;
    const options = {
      recipientEmail: form.elements.recipientEmail.value.trim(),
      permission: form.elements.permission.value === 'edit' ? 'edit' : 'view',
      days: Number(form.elements.expiresDays.value || 0),
      passcode: form.elements.passcode.value,
    };
    if (job.several) {
      job.options = options;
      job.results = new Map();
      setShareFields(false);
      await shareSeveral(job, worker, item, job.rows);
      if (shareJob !== job) return;
      el('share-submit').hidden = true;
      el('share-results').scrollIntoView({ block: 'nearest' });
      return;
    }
    const result = await shareItem(worker, item, job.rows[0].id, options);
    if (!result) return;
    el('share-package-text').value = result.packageText;
    el('share-key-text').value = result.shareKey || '';
    el('share-key-box').hidden = !result.shareKey;
    el('share-output').hidden = false;
    if (selectingItems()) stopSelecting();
    await refresh();
    void runSync();
  }, form.querySelector('button[type=submit]'));
};

el('share-copy-package').onclick = () => {
  const pkg = el('share-package-text').value;
  if (session && pkg) void copySecret(session, Promise.resolve(pkg), 'item.copied');
};
el('share-copy-key').onclick = () => {
  const key = el('share-key-text').value;
  if (session && key) void copySecret(session, Promise.resolve(key), 'item.copied');
};
el('share-dialog').addEventListener('close', () => {
  shareJob = undefined;
  el('share-form').reset();
  el('share-package-text').value = '';
  el('share-key-text').value = '';
  el('share-output').hidden = true;
  el('share-results').replaceChildren();
});

function openShareImportDialog() {
  if (!session) return;
  const form = el('share-import-form');
  form.reset();
  form.querySelector('.form-message').textContent = '';
  el('share-import-dialog').showModal();
}

el('share-import-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    const item = profile;
    if (!worker || !item) return;
    const packageText = form.elements.packageText.value;
    const secret = form.elements.secret.value;
    let opened;
    try {
      opened = await openSharePackage(packageText, secret, Date.now());
    } catch (error) {
      throw new VaultUiError(/expired/i.test(error?.message) ? 'shared.expiredError' : 'shared.decryptError');
    }
    if (session !== worker) return;
    const id = await worker.call('id');
    const now = Date.now();
    const envelope = await worker.call('seal', id, 1, {
      type: 'sharedItem',
      title: opened.payload.title,
      direction: 'incoming',
      sourceRecordId: '',
      sourceType: opened.payload.type,
      shareId: opened.shareId,
      senderEmail: opened.senderEmail,
      recipientEmail: opened.recipientEmail || user?.email || '',
      permission: opened.permission,
      status: 'active',
      expiresAt: opened.expiresAt,
      createdAt: opened.createdAt || now,
      modifiedAt: now,
      payload: opened.payload,
    });
    if (session !== worker) return;
    await store.append(item.id, [{ id, envelope }]);
    el('share-import-dialog').close();
    message('account.saved');
    await refresh();
    void runSync();
  }, form.querySelector('button[type=submit]'));
};

async function saveIncomingShareToVault(row) {
  const worker = session;
  const item = profile;
  if (!worker || !item || !row) return;
  await action(null, async () => {
    const shareDoc = await worker.call('open', row.id, row.envelope);
    if (session !== worker || !shareDoc?.payload?.title) return;
    const newId = await worker.call('id');
    const now = Date.now();
    const envelope = await worker.call('seal', newId, 1, {
      ...shareDoc.payload,
      modifiedAt: now,
      passwordChangedAt: shareDoc.payload.type === 'password' && shareDoc.payload.password ? now : 0,
    });
    if (session !== worker) return;
    await store.append(item.id, [{ id: newId, envelope }]);
    message('shared.savedToVault');
    await refresh();
    void runSync();
  });
}

async function revokeShareAccess(sourceRow, shareId) {
  const worker = session;
  const item = profile;
  if (!worker || !item) return;
  if (sourceRow) {
    const source = await worker.call('open', sourceRow.id, sourceRow.envelope);
    if (session !== worker || !source) return;
    const nextShares = (source.sharedWith ?? []).map(s => s.shareId === shareId ? { ...s, status: 'revoked' } : s);
    const env = await worker.call('seal', sourceRow.id, sourceRow.envelope.revision + 1, {
      ...source,
      sharedWith: nextShares,
      modifiedAt: Date.now(),
    });
    if (session !== worker) return;
    await store.commit(item.id, sourceRow.id, sourceRow.envelope, env);
  }
  const ledgerRow = rows.find(r => r.info?.type === 'sharedItem' && r.info.shareId === shareId && !r.info.trashed);
  if (ledgerRow) {
    const ledgerDoc = await worker.call('open', ledgerRow.id, ledgerRow.envelope);
    if (session === worker && ledgerDoc) {
      const ledgerEnv = await worker.call('seal', ledgerRow.id, ledgerRow.envelope.revision + 1, {
        ...ledgerDoc,
        status: 'revoked',
        modifiedAt: Date.now(),
      });
      if (session === worker) await store.commit(item.id, ledgerRow.id, ledgerRow.envelope, ledgerEnv);
    }
  }
  message('shared.revoked');
  await refresh();
  void runSync();
}

async function revokeSharedItemRow(shareRow) {
  const sourceRow = shareRow.info?.sourceRecordId
    ? rows.find(r => r.id === shareRow.info.sourceRecordId && !r.info?.trashed)
    : undefined;
  await action(null, () => revokeShareAccess(sourceRow, shareRow.info?.shareId));
}

async function openManageShareDialog(row) {
  const worker = session;
  if (!worker || !row) return;
  activeManageShareRow = row;
  await action(null, async () => {
    const item = await worker.call('detail', row.id, row.envelope);
    if (session !== worker || !item) return;
    const listEl = el('manage-share-list');
    const shares = item.sharedWith ?? [];
    if (!shares.length) {
      listEl.replaceChildren(node('p', t('shared.noShares'), 'muted'));
    } else {
      listEl.replaceChildren(...shares.map(entry => {
        const rowEl = node('div', '', 'tool-row');
        const infoCol = node('div', '', 'tool-row-info');
        const statusKey = entry.status === 'revoked' ? 'shared.statusRevoked' : 'shared.statusActive';
        infoCol.append(
          node('strong', entry.recipientEmail || entry.shareId),
          node('small', `${t(entry.permission === 'edit' ? 'shared.permissionEdit' : 'shared.permissionView')} · ${t(statusKey)}`, 'muted'),
        );
        const actionsCol = node('div', '', 'tool-row-actions');
        if (entry.status === 'active') {
          actionsCol.append(button(t('shared.revoke'), async () => {
            await action(null, async () => {
              await revokeShareAccess(row, entry.shareId);
              const refreshed = rows.find(r => r.id === row.id);
              if (refreshed && el('manage-share-dialog').open) await openManageShareDialog(refreshed);
            });
          }, 'danger'));
        }
        rowEl.append(infoCol, actionsCol);
        return rowEl;
      }));
    }
    if (!el('manage-share-dialog').open) el('manage-share-dialog').showModal();
  });
}

// --- Encrypted File Attachments ---
async function attachFileToVaultRecord(worker, item, targetRow, parentRecord, file) {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new VaultUiError('attach.tooLarge');
  const existingAtts = parentRecord.attachments ?? [];
  if (existingAtts.length >= MAX_ATTACHMENTS_PER_ITEM) throw new VaultUiError('attach.tooMany');
  const totalBytes = existingAtts.reduce((sum, a) => sum + a.size, 0) + file.size;
  if (totalBytes > MAX_ITEM_ATTACHMENTS_BYTES) throw new VaultUiError('attach.totalTooLarge');

  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    const attachmentId = await worker.call('id');
    const { sha256, size, chunks } = await splitAttachmentIntoChunks(bytes, {
      parentId: targetRow.id,
      attachmentId,
      idGenerator: () => worker.call('id'),
    });
    const sealedChunks = [];
    for (const chunk of chunks) {
      if (session !== worker) throw new VaultUiError('error.locked');
      const env = await worker.call('seal', chunk.id, 1, chunk.record);
      sealedChunks.push({ id: chunk.id, envelope: env });
    }
    await store.append(item.id, sealedChunks);
    const meta = {
      id: attachmentId,
      name: sanitizeAttachmentName(file.name),
      mimeType: sanitizeMimeType(file.type),
      size,
      sha256,
      chunkIds: chunks.map(c => c.id),
      createdAt: Date.now(),
    };
    const nextRecord = {
      ...parentRecord,
      attachments: [...existingAtts, meta],
      modifiedAt: Date.now(),
    };
    const nextEnvelope = await worker.call('seal', targetRow.id, targetRow.envelope.revision + 1, nextRecord);
    if (session !== worker) throw new VaultUiError('error.locked');
    await store.commit(item.id, targetRow.id, targetRow.envelope, nextEnvelope);
    return { account: nextRecord, envelope: nextEnvelope };
  } finally {
    bytes.fill(0);
  }
}

/** Gives a file to the user and tells whether it was saved. The Android app has no downloads, so it asks where to keep the file. */
async function saveFile(name, bytes, type = 'application/octet-stream') {
  if (android) return (await devicePlugin.saveFile({ name, type, data: toBase64(bytes) })).saved;
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = node('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

async function downloadEncryptedAttachment(row, att) {
  const worker = session;
  const item = profile;
  if (!worker || !item || !att) return;
  await action(null, async () => {
    const allRows = await store.list(item.id);
    const chunkRecords = [];
    for (const cid of att.chunkIds) {
      const match = allRows.find(r => r.id === cid);
      if (!match) throw new VaultUiError('attach.failed');
      const opened = await worker.call('openAttachmentChunk', cid, match.envelope);
      if (session !== worker || !opened || opened.parentId !== row.id || opened.attachmentId !== att.id) {
        throw new VaultUiError('attach.failed');
      }
      chunkRecords.push(opened);
    }
    const bytes = await reassembleAttachmentChunks(chunkRecords, att.sha256, att.size);
    try {
      if (await saveFile(sanitizeAttachmentName(att.name), bytes) && session === worker) message('attach.saved');
    } finally {
      bytes.fill(0);
    }
  });
}

async function removeAttachmentFromRecord(row, att) {
  const worker = session;
  const item = profile;
  if (!worker || !item) return;
  await action(null, async () => {
    const full = await worker.call('open', row.id, row.envelope);
    if (session !== worker || !full) return;
    for (const cid of att.chunkIds) {
      const chunkRow = rows.find(r => r.id === cid);
      if (chunkRow) {
        const delEnv = await worker.call('remove', chunkRow.id, chunkRow.envelope.revision + 1);
        await store.commit(item.id, chunkRow.id, chunkRow.envelope, delEnv);
      }
    }
    const nextAttachments = (full.attachments ?? []).filter(a => a.id !== att.id);
    const nextEnv = await worker.call('seal', row.id, row.envelope.revision + 1, {
      ...full,
      attachments: nextAttachments,
      modifiedAt: Date.now(),
    });
    if (session !== worker) return;
    await store.commit(item.id, row.id, row.envelope, nextEnv);
    message('attach.removed');
    await refresh();
    void runSync();
  });
}

async function openAttachmentsDialog(row) {
  const worker = session;
  if (!worker || !row) return;
  activeAttachRow = row;
  el('attachments-status').textContent = '';
  el('attachment-file-input').value = '';
  const item = await worker.call('detail', row.id, row.envelope);
  if (session !== worker || !item) return;
  const listEl = el('attachments-list');
  const atts = item.attachments ?? [];
  if (!atts.length) {
    listEl.replaceChildren(node('p', t('attach.empty'), 'muted'));
  } else {
    listEl.replaceChildren(...atts.map(att => {
      const rowEl = node('div', '', 'tool-row');
      const infoCol = node('div', '', 'tool-row-info');
      infoCol.append(node('strong', att.name), node('small', `${Math.max(1, Math.round(att.size / 1024))} KB`, 'muted'));
      const actionsCol = node('div', '', 'tool-row-actions');
      actionsCol.append(
        button(t('attach.download'), () => void downloadEncryptedAttachment(row, att), 'side-button'),
        button(t('attach.remove'), async () => {
          await removeAttachmentFromRecord(row, att);
          const refreshed = rows.find(r => r.id === row.id);
          if (refreshed && el('attachments-dialog').open) await openAttachmentsDialog(refreshed);
        }, 'danger'),
      );
      rowEl.append(infoCol, actionsCol);
      return rowEl;
    }));
  }
  if (!el('attachments-dialog').open) el('attachments-dialog').showModal();
}

el('attachment-file-input').onchange = event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  void attachToSavedItem(activeAttachRow, file);
};

async function attachToSavedItem(row, file) {
  const worker = session;
  const item = profile;
  if (!file || !worker || !item || !row) return;
  const statusEl = el('attachments-status');
  statusEl.textContent = '';
  try {
    const full = await worker.call('open', row.id, row.envelope);
    if (session !== worker || !full) return;
    await attachFileToVaultRecord(worker, item, row, full, file);
    message('attach.added');
    await refresh();
    void runSync();
    const updatedRow = rows.find(r => r.id === row.id);
    if (updatedRow) {
      if (draft?.id === updatedRow.id) {
        draft = updatedRow;
        draftItem = await worker.call('open', updatedRow.id, updatedRow.envelope);
        renderEditorAttachmentsList(draftItem?.attachments ?? []);
      }
      if (el('attachments-dialog').open) await openAttachmentsDialog(updatedRow);
    }
  } catch (error) {
    const problem = errorKey(error, 'attach.failed');
    if (el('attachments-dialog').open) statusEl.textContent = t(problem);
    else message(problem);
  }
}

// --- Saved Undelivered Addresses ---
const savedEmailAliases = () => rows.filter(row => row.info?.type === 'emailMask' && !row.info.trashed);

function renderOldEmails() {
  el('old-emails-list').replaceChildren(...savedEmailAliases().map(row => {
    const { alias, website, forwardTo } = row.info;
    const entry = node('div', '', 'tool-row');
    const details = node('div', '', 'tool-row-info');
    const address = node('strong', alias);
    address.dir = 'ltr';
    details.append(address);
    for (const text of [website, forwardTo]) if (text) details.append(node('small', text, 'muted'));
    const actions = node('div', '', 'tool-row-actions');
    actions.append(button(t('oldEmail.copy'), () => void copySecret(session, Promise.resolve(alias), 'item.copied'), 'side-button'));
    entry.append(details, actions);
    return entry;
  }));
}

function openOldEmails() {
  if (!session) return;
  renderOldEmails();
  el('tool-old-emails').showModal();
}

// --- Emergency Access Tool ---
function renderEmergencyContactsList() {
  const listEl = el('emergency-contacts-list');
  const contacts = rows.filter(r => r.info?.type === 'emergencyContact' && !r.info.trashed);
  if (!contacts.length) {
    listEl.replaceChildren(node('p', t('emergency.empty'), 'muted'));
    return;
  }
  listEl.replaceChildren(...contacts.map(row => {
    const info = row.info;
    const state = computeEmergencyGrantState(info, Date.now());
    const statusMap = {
      configured: t('emergency.statusConfigured'),
      kit_issued: t('emergency.statusKitIssued'),
      pending_grant: t('emergency.statusPending', { count: number(state.remainingDays) }),
      granted: t('emergency.statusGranted'),
      revoked: t('emergency.statusRevoked'),
    };
    const rowEl = node('div', '', 'tool-row');
    const infoCol = node('div', '', 'tool-row-info');
    infoCol.append(
      node('strong', `${info.title} (${info.contactEmail})`),
      node('small', `${t(info.permission === 'takeover' ? 'emergency.permTakeover' : 'emergency.permView')} · ${t('emergency.waitDaysValue', { count: number(info.waitDays) })} · ${statusMap[state.effectiveStatus]}`, 'muted'),
    );
    const actionsCol = node('div', '', 'tool-row-actions');
    actionsCol.append(
      button(t('emergency.exportKit'), () => {
        const inlineBox = rowEl.querySelector('.emergency-inline-export');
        if (inlineBox) { inlineBox.remove(); return; }
        const formEl = document.createElement('form');
        formEl.className = 'emergency-inline-export';
        const passInput = document.createElement('input');
        passInput.type = 'password';
        passInput.required = true;
        passInput.minLength = 12;
        passInput.maxLength = 256;
        passInput.autocomplete = 'off';
        passInput.placeholder = t('emergency.kitPassphrase');
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'submit';
        confirmBtn.className = 'main-button';
        confirmBtn.textContent = t('emergency.exportKit');
        formEl.append(withEye(passInput), confirmBtn);
        formEl.onsubmit = event => {
          event.preventDefault();
          const passphrase = passInput.value;
          passInput.value = '';
          void exportEmergencyKitForContact(row, passphrase);
        };
        rowEl.append(formEl);
        passInput.focus();
      }, 'side-button'),
      state.effectiveStatus !== 'revoked' && state.effectiveStatus !== 'pending_grant'
        ? button(t('emergency.requestAccess'), () => void action(null, () => {
          const next = initiateEmergencyGrantRequest(info, Date.now());
          return changeItem(row, { status: next.status, grantRequestedAt: next.grantRequestedAt, grantAfterAt: next.grantAfterAt })
            .then(renderEmergencyContactsList);
        }), 'side-button')
        : null,
      state.effectiveStatus !== 'revoked'
        ? button(t('emergency.revoke'), () => void action(null, () => changeItem(row, { status: 'revoked' }).then(renderEmergencyContactsList)), 'danger')
        : null,
    );
    rowEl.append(infoCol, actionsCol);
    return rowEl;
  }));
}

async function exportEmergencyKitForContact(row, passphrase) {
  const worker = session;
  if (!worker || !row || typeof passphrase !== 'string' || passphrase.length < 12) return;
  await action(null, async () => {
    const exported = await worker.call('exportRecordsForEmergency',
      rows.filter(r => r.info && !r.unreadable).map(({ id, envelope }) => ({ id, envelope })));
    if (session !== worker) return;
    const kitJson = await createEmergencyKit(exported, {
      contactEmail: row.info.contactEmail,
      permission: row.info.permission,
      waitDays: row.info.waitDays,
      passphrase,
    });
    if (!await saveFile(`hirz-emergency-${row.info.contactEmail.replace(/[^a-z0-9]/gi, '_')}.json`, new TextEncoder().encode(kitJson), 'application/json')) return;
    if (session !== worker) return;
    await changeItem(row, { status: 'kit_issued' });
    renderEmergencyContactsList();
    message('emergency.kitExported');
  });
}

function openEmergencyAccess() {
  if (!session) return;
  el('emergency-form').reset();
  el('emergency-import-form').reset();
  el('emergency-form').querySelector('.form-message').textContent = '';
  el('emergency-import-form').querySelector('.form-message').textContent = '';
  el('emergency-kit-results').replaceChildren();
  renderEmergencyContactsList();
  el('tool-emergency').showModal();
}

el('emergency-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const worker = session;
    const item = profile;
    if (!worker || !item) return;
    const title = form.elements.title.value.trim();
    const contactEmail = form.elements.contactEmail.value.trim();
    const permission = form.elements.permission.value === 'takeover' ? 'takeover' : 'view';
    const waitDays = Number(form.elements.waitDays.value || 7);
    const id = await worker.call('id');
    const now = Date.now();
    const envelope = await worker.call('seal', id, 1, {
      type: 'emergencyContact',
      title,
      contactEmail,
      permission,
      waitDays,
      status: 'configured',
      grantRequestedAt: 0,
      grantAfterAt: 0,
      createdAt: now,
      modifiedAt: now,
    });
    if (session !== worker) return;
    await store.append(item.id, [{ id, envelope }]);
    form.reset();
    await refresh();
    renderEmergencyContactsList();
    void runSync();
  }, form.querySelector('button[type=submit]'));
};

el('emergency-import-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(form, async () => {
    const file = form.elements.kitFile.files?.[0];
    const passphrase = form.elements.passphrase.value;
    form.elements.passphrase.value = '';
    if (!file) return;
    const kitJson = await file.text();
    const unlocked = await openEmergencyKit(kitJson, passphrase);
    const resultsEl = el('emergency-kit-results');
    const summary = node('p', t('emergency.kitDecrypted', { count: number(unlocked.records.length) }), 'muted');
    const itemRows = unlocked.records.slice(0, 20).map(rec => {
      const rEl = node('div', '', 'tool-row');
      const col = node('div', '', 'tool-row-info');
      col.append(node('strong', rec.title || rec.type), rec.username ? node('small', rec.username, 'muted') : null);
      rEl.append(col);
      return rEl;
    });
    resultsEl.replaceChildren(summary, ...itemRows);
  }, form.querySelector('button[type=submit]'));
};

// Only the browser extension adds something here.
host.connect?.({
  vaultId: () => session && profile?.header.vaultId,
  profileId: () => profile?.id,
  openShared: () => openShared().catch(() => false),
  lockedElsewhere: () => {
    session?.release();
    lock('vault.locked');
  },
  copiedUntil: () => clipboard?.expiry ?? 0,
  refresh, message, t, locksOnLeaving, noteItemUse, renderRecord, currentPage,
  rows: () => rows,
  selecting: () => selecting,
  openPage: page => {
    openTab(page.tab, page.collection, page.folder);
    const record = rows.find(row => row.id === page.record && row.info && !row.info.trashed && !row.conflict);
    if (record) void openRecordView(record, false);
  },
  editor: {
    form: editor, dialog: el('editor'), open: openEditor,
    itemId: () => draft?.id ?? '',
    customFields: () => editorExtras.readFields(),
    reminderDate: () => editorExtras.reminderDate,
    restore({ values, websites, customFields, reminderDate }) {
      for (const [name, value] of Object.entries(values)) {
        const field = editor.elements.namedItem(name);
        if (field?.type === 'checkbox') field.checked = value;
        else if (field) field.value = value;
      }
      if (websites) {
        websiteInputs.replaceChildren();
        for (const website of websites) addWebsiteInput(website);
      }
      if (customFields || reminderDate !== undefined) {
        editorExtras.load({
          customFields: customFields ?? editorExtras.readFields(), reminderDate: reminderDate ?? editorExtras.reminderDate,
        });
      }
      if (editor.elements.totp.value) el('editor-totp-section').hidden = false;
      refreshEditorIcon();
    },
  },
});
