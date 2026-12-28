import {
  sendBackgroundMessage,
  loadPopupPrefs,
  savePopupPrefs,
  loadLastUsed,
  saveLastUsed,
  clearLastUsed,
  onSessionChanged,
} from '../popup/rpc.js';
import { unlockWithFingerprint } from '../popup/biometric.js';
import { normalizeLanguage, translate, formatSyncTime } from '../popup/i18n.js';
import { firebaseOptions, useEmulators } from '../core/config.js';
import { parseMatchUrl } from '../core/domain-match.js';
import { generatePassphrase } from '../popup/passphrase.js';
import { ITEM_FIELDS } from '../core/item-fields.js';
import { createOtherItems } from './other-items.js';

const $ = (id) => document.getElementById(id);
// The web app, for what only the app can do. A local build has none.
const APP_URL = !useEmulators && firebaseOptions?.projectId ? `https://${firebaseOptions.projectId}.web.app/` : '';

const state = {
  lang: 'en',
  theme: 'system',
  view: 'vault', // 'vault' | 'shared' | 'trash' | 'folder' | 'generator' | 'settings'
  before: ['vault', null], // The view under Settings
  activeFolderId: null,
  category: 'all',
  sortBy: 'title',
  sortDir: 'asc',
  search: '',
  items: [],
  folders: [],
  trash: [],
  shared: [],
  lastUsed: new Map(),
  selectedIds: new Set(),
  userEmail: '',
  avatarPhoto: null,
  lastSyncedAt: null,
  hasSyncConflict: false,
  pending: null,
  busy: false,
  autoLockMinutes: 15,
  passkeysEnabled: true,
  autoCopyTotp: false,
  biometricAvailable: false,
  biometricEnabled: false,
  biometricProvider: null,
  biometricReady: false,
  detailItem: null,
  detailPassword: null,
  detailRevealed: false,
  totpTimer: null,
  totpPeriod: 30,
  totpExpiresAt: 0,
  editingId: null,
  menuItemId: null,
  genMode: 'random',
  genValue: '',
  toastTimer: null,
  lastActivityPing: 0,
};

function t(key, vars) {
  return translate(state.lang, key, vars);
}

function applyTheme(theme) {
  state.theme = theme === 'light' || theme === 'dark' ? theme : 'system';
  const prefersDark = Boolean(globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  const resolved = state.theme === 'system' ? (prefersDark ? 'dark' : 'light') : state.theme;
  document.documentElement.setAttribute('data-theme', resolved);
}

function applyLanguage(lang) {
  state.lang = normalizeLanguage(lang);
  document.documentElement.lang = state.lang;
  document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-label]').forEach((el) => {
    const key = el.getAttribute('data-label');
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  });
  document.querySelectorAll('[data-title]').forEach((el) => {
    const key = el.getAttribute('data-title');
    if (key) {
      const label = t(key);
      el.setAttribute('title', label);
      el.setAttribute('aria-label', label);
    }
  });
  updateHeading();
  updateSyncLabels();
}

function showToast(message) {
  const el = $('toast');
  if (!el) return;
  clearTimeout(state.toastTimer);
  el.textContent = message;
  el.hidden = false;
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

function setBanner(el, text) {
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
}

function extractHost(item) {
  const raw = (item?.url || item?.websites?.[0] || '').trim();
  return parseMatchUrl(raw, { allowBareDomain: true })?.host || '';
}

function safeOpenUrl(raw) {
  const parsed = parseMatchUrl((raw || '').trim(), { allowBareDomain: true });
  if (!parsed?.host) return;
  const candidate = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${parsed.host}`;
  if (typeof chrome !== 'undefined' && typeof chrome?.tabs?.create === 'function') {
    void chrome.tabs.create({ url: candidate });
  }
}

function avatarTone(host) {
  const name = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!name) return 'violet';
  if (/(^|\.)amazon\.(com|ca|de|fr|it|es|in|ae|sa|co\.uk|co\.jp|com\.au)$/.test(name)) return 'amber';
  if (/(^|\.)(netflix|youtube)\.com$/.test(name)) return 'red';
  if (/(^|\.)(google|microsoft|facebook|paypal)\.com$/.test(name)) return 'blue';
  return ['blue', 'violet', 'green'][Array.from(name).reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 3];
}

function applyAvatarTone(el, host) {
  if (!el?.classList) return;
  for (const tone of ['blue', 'violet', 'green', 'amber', 'red']) {
    el.classList.remove(`tone-${tone}`);
  }
  el.classList.add(`tone-${avatarTone(host)}`);
}

/** A drawing of the app. vault.css gives each name its picture. */
function makeIcon(name) {
  const icon = document.createElement('span');
  icon.className = `icon icon-${name}`;
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

const OTHER_TYPES = { note: 'full.catNotes', card: 'full.catCards', contact: 'full.catContacts', document: 'full.catDocuments', sharedItem: 'shared.item' };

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

function setAvatarImage(container, src, fallbackFn) {
  const img = document.createElement('img');
  img.className = 'avatar-img';
  img.alt = '';
  img.addEventListener('error', () => fallbackFn(), { once: true });
  img.src = src;
  container.replaceChildren(img);
}

const VALID_AVATAR_RE = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const VALID_FAVICON_RE = /^data:image\/(webp|png|jpeg|x-icon);base64,[A-Za-z0-9+/=]+$/;
const faviconCache = new Map();

function formatDate(ts) {
  if (!ts || !Number.isFinite(ts)) return t('full.neverUsed');
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 60_000) return t('full.timeJustNow');
  if (diffMs >= 60_000 && diffMs < 3_600_000) return t('full.timeMinutesAgo', { n: Math.floor(diffMs / 60_000) });
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) return t('full.timeHoursAgo', { n: Math.floor(diffMs / 3_600_000) });
  if (diffMs >= 86_400_000 && diffMs < 2 * 86_400_000) return t('full.timeYesterday');
  if (diffMs >= 2 * 86_400_000 && diffMs < 7 * 86_400_000) return t('full.timeDaysAgo', { n: Math.floor(diffMs / 86_400_000) });
  try {
    return new Intl.DateTimeFormat(state.lang === 'ar' ? 'ar' : 'en', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleDateString();
  }
}

function folderNameById(id) {
  if (!id) return t('full.noFolder');
  const match = state.folders.find((f) => f.id === id);
  return match?.title || t('full.noFolder');
}

function clearAvatarAndFavicons() {
  state.avatarPhoto = null;
  faviconCache.clear();
  const settingsAvatar = $('settings-avatar');
  if (settingsAvatar) {
    settingsAvatar.replaceChildren();
    settingsAvatar.textContent = '';
  }
  for (const id of ['top-initials', 'account-avatar', 'account-email']) $(id)?.replaceChildren();
}

// The eye of each hidden field.
const EYES = [
  ['toggle-signin-password', 'signin-password'],
  ['toggle-unlock-password', 'unlock-password'],
  ['toggle-edit-password', 'edit-password'],
  ['toggle-edit-totp', 'edit-totp'],
  ['toggle-pending-password', 'pending-password-input'],
];

function showSecret(toggle, input, show) {
  if (!$(toggle) || !$(input)) return;
  $(input).type = show ? 'text' : 'password';
  $(toggle).setAttribute('aria-pressed', String(show));
  $(toggle).title = t(show ? 'action.hide' : 'action.show');
  $(toggle).setAttribute('aria-label', $(toggle).title);
  $(toggle).querySelector('.eye-open').toggleAttribute('hidden', show); // An SVG has no `hidden` property.
  $(toggle).querySelector('.eye-closed').toggleAttribute('hidden', !show);
}

function clearSensitiveDom() {
  otherItems.clear();
  state.detailPassword = null;
  state.detailRevealed = false;
  const pwdEl = $('detail-password');
  if (pwdEl) pwdEl.textContent = '••••••••••••';
  const revealBtn = $('btn-detail-reveal');
  if (revealBtn) {
    revealBtn.setAttribute('aria-pressed', 'false');
    revealBtn.querySelector('.eye-open')?.removeAttribute('hidden');
    revealBtn.querySelector('.eye-closed')?.setAttribute('hidden', '');
  }
  const totpEl = $('detail-totp-code');
  if (totpEl) totpEl.textContent = '••••••';
  const notesEl = $('detail-notes');
  if (notesEl) notesEl.textContent = '';
  const editNotes = $('edit-notes');
  if (editNotes) editNotes.value = '';
  for (const [toggle, input] of EYES) showSecret(toggle, input, false);
  state.genValue = '';
  $('gen-output')?.replaceChildren();
  stopTotpTimer();
  for (const id of ['unlock-password', 'signin-password', 'edit-password', 'edit-totp', 'pending-password-input']) {
    const input = $(id);
    if (input) input.value = '';
  }
}

function stopTotpTimer() {
  if (state.totpTimer) {
    clearInterval(state.totpTimer);
    state.totpTimer = null;
  }
}

function pingActivity() {
  const now = Date.now();
  if (now - state.lastActivityPing < 15000) return;
  state.lastActivityPing = now;
  void sendBackgroundMessage('hirz:touchActivity').then((res) => {
    if (res?.ok && !res.unlocked) void refreshState({ onlyChanges: true });
  });
}

let shell = 'loading';
function setShellState(mode) {
  shell = mode;
  $('state-loading').hidden = mode !== 'loading';
  $('state-signed-out').hidden = mode !== 'signed-out';
  $('state-locked').hidden = mode !== 'locked';
  $('state-unlocked').hidden = mode !== 'unlocked';
  if (mode !== 'unlocked') {
    state.items = [];
    state.folders = [];
    state.trash = [];
    state.shared = [];
    state.before = ['vault', null];
    state.selectedIds.clear();
    $('vault-table-body')?.replaceChildren();
    closeAllOverlays();
    // The page stays open behind the lock screen, so nothing of the vault may stay in it.
    state.view = 'vault';
    state.activeFolderId = null;
    state.search = '';
    $('vault-search').value = '';
    $('item-editor-form').reset();
    for (const id of ['folder-list', 'detail-websites', 'detail-move-select', 'detail-initial', 'detail-title',
      'detail-host', 'detail-username']) $(id).replaceChildren();
    updateHeading();
    clearSensitiveDom();
    clearAvatarAndFavicons();
  }
}

function closeAllOverlays() {
  $('detail-drawer').hidden = true;
  $('editor-drawer').hidden = true;
  $('other-drawer').hidden = true;
  $('document-menu').hidden = true;
  $('folder-dialog').hidden = true;
  $('notifications-popover').hidden = true;
  $('row-menu').hidden = true;
  $('account-menu').hidden = true;
  $('btn-top-profile').setAttribute('aria-expanded', 'false');
  const createMenu = $('create-menu');
  if (createMenu) createMenu.hidden = true;
  $('btn-create-item')?.setAttribute('aria-expanded', 'false');
  const moreMenu = $('more-categories-menu');
  if (moreMenu) moreMenu.hidden = true;
  $('btn-cat-more')?.setAttribute('aria-expanded', 'false');
  $('btn-notifications').setAttribute('aria-expanded', 'false');
  state.detailItem = null;
  state.menuItemId = null;
  clearSensitiveDom();
}

function applyHashView() {
  const hash = (globalThis.location?.hash || '').replace(/^#/, '');
  const [, action, target] = /^(new|item)-([\w-]+)$/.exec(hash) ?? [];
  if (action) {
    // The popup asks for this once. A reload or an unlock must not open it again.
    globalThis.history?.replaceState(null, '', globalThis.location.pathname);
    setView('vault');
    const item = action === 'item' && state.items.find((entry) => entry.id === target);
    if (item) void openDetail(item);
    else if (action === 'new' && Object.hasOwn(ITEM_FIELDS, target)) void otherItems.open(target);
    return;
  }
  if (hash === 'settings') setView('settings');
  else if (hash === 'generator') setView('generator');
  else if (hash === 'trash' || hash === 'shared') setView(hash);
  else setView('vault');
}

function setView(view, folderId = null) {
  if (view === 'settings' && state.view !== 'settings') state.before = [state.view, state.activeFolderId];
  state.view = view;
  state.activeFolderId = view === 'folder' ? folderId : null;
  state.selectedIds.clear();
  updateSelectionBar();

  const isTableView = !['generator', 'settings'].includes(view);
  $('view-vault').hidden = !isTableView;
  $('view-generator').hidden = view !== 'generator';
  $('view-settings').hidden = view !== 'settings';

  for (const el of document.querySelectorAll('.sidebar .nav-item, #nav-settings')) {
    el.classList.remove('is-active');
    el.removeAttribute('aria-current');
  }
  markActive($(`nav-${view}`));
  if (view === 'folder' && folderId) {
    const folderBtn = $('folder-list')?.querySelector(`[data-folder-id="${CSS.escape(folderId)}"]`);
    if (folderBtn) markActive(folderBtn);
  }

  $('btn-create-item').hidden = view === 'trash' || view === 'shared';
  $('category-tabs').hidden = view === 'shared';
  $('view-vault').dataset.view = view;
  updateHeading();
  if (isTableView) renderTable();
  if (view === 'generator' && !state.genValue) void regeneratePassword();
  if (view === 'settings') renderSettings();
}

function markActive(el) {
  if (!el) return;
  el.classList.add('is-active');
  el.setAttribute('aria-current', 'page');
}

function updateHeading() {
  const h = $('vault-heading');
  if (!h) return;
  if (state.view === 'trash') h.textContent = t('nav.trash');
  else if (state.view === 'shared') h.textContent = t('browse.shared');
  else if (state.view === 'folder') h.textContent = folderNameById(state.activeFolderId);
  else h.textContent = t('nav.vault');
}

function updateSyncLabels() {
  const text = state.lastSyncedAt
    ? (state.hasSyncConflict ? formatSyncTime(state.lang, state.lastSyncedAt) : t('bottom.upToDate'))
    : '';
  const sidebarSync = $('sidebar-sync-status');
  if (sidebarSync) sidebarSync.textContent = text;
  const settingsSync = $('settings-sync-status');
  if (settingsSync) settingsSync.textContent = state.lastSyncedAt ? formatSyncTime(state.lang, state.lastSyncedAt) : '';
  const dot = $('notifications-dot');
  if (dot) dot.hidden = !state.hasSyncConflict;
  $('sync-dot').hidden = !state.hasSyncConflict;
}

function renderFolders() {
  const list = $('folder-list');
  if (!list) return;
  list.replaceChildren();
  for (const folder of state.folders) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-item';
    btn.dataset.folderId = folder.id;
    btn.setAttribute('role', 'listitem');
    if (state.view === 'folder' && state.activeFolderId === folder.id) {
      markActive(btn);
    }
    const folderIcon = makeIcon('sidebar-folder');
    const label = document.createElement('span');
    label.className = 'nav-label';
    label.textContent = folder.title || folder.id;
    btn.append(folderIcon, label);
    btn.addEventListener('click', () => setView('folder', folder.id));
    list.append(btn);
  }
}

function filteredItems() {
  const base = state.view === 'trash'
    ? state.trash
    : state.view === 'shared'
    ? state.shared
    : state.view === 'folder'
      ? state.items.filter((item) => item.folderId === state.activeFolderId)
      : state.items;

  const query = state.search.trim().toLowerCase();
  const byCategory = base.filter((item) => {
    if (state.category === 'all' || state.view === 'shared') return true;
    if (state.category === 'password') return item.type === 'password' && !item.passkeyOnly;
    if (state.category === 'passkey') return Boolean(item.hasSiteKey || item.passkeyOnly);
    return item.type === state.category;
  });

  const byQuery = query
    ? byCategory.filter((item) => {
        const hay = [
          item.title,
          item.username,
          item.url,
          ...(Array.isArray(item.websites) ? item.websites : []),
          folderNameById(item.folderId),
        ].join(' ').toLowerCase();
        return hay.includes(query);
      })
    : byCategory;

  const dir = state.sortDir === 'desc' ? -1 : 1;
  return [...byQuery].sort((a, b) => {
    if (state.sortBy === 'lastUsed') {
      const ta = state.lastUsed.get(a.id) || a.modifiedAt || 0;
      const tb = state.lastUsed.get(b.id) || b.modifiedAt || 0;
      return (ta - tb) * dir;
    }
    if (state.sortBy === 'folder') {
      return folderNameById(a.folderId).localeCompare(folderNameById(b.folderId), state.lang) * dir;
    }
    return String(a.title || '').localeCompare(String(b.title || ''), state.lang) * dir;
  });
}

const EMPTY_ICONS = { trash: 'tabler-trash', folder: 'empty-folder', passkey: 'category-passkey', note: 'empty-note', card: 'empty-card', contact: 'new-contact', document: 'new-document' };

function renderTable() {
  const rows = filteredItems();
  const body = $('vault-table-body');
  const empty = $('vault-empty');
  const table = $('vault-table');
  body.replaceChildren();
  // A vault without items starts with the ways to fill it.
  const start = state.view === 'vault' && !state.items.length && !state.search.trim();
  $('vault-start').hidden = !start;
  $('view-vault').classList.toggle('is-start', start);
  $('view-vault').classList.toggle('is-bare', !rows.length && !state.search.trim() && (state.view === 'shared' || state.view === 'trash' && !state.trash.length));

  if (rows.length === 0) {
    table.hidden = true;
    empty.hidden = start;
    $('empty-icon').className = `empty-icon${state.view === 'shared' ? ' is-shared' : ''}`;
    $('empty-icon').replaceChildren(...(state.view === 'shared' ? [] : [makeIcon(EMPTY_ICONS[state.view] ?? EMPTY_ICONS[state.category] ?? 'empty-password')]));
    const emptyMap = {
      passkey: 'vault.emptyPasskeys',
      note: 'vault.emptyNotes',
      card: 'vault.emptyCards',
      contact: 'vault.emptyContacts',
      document: 'vault.emptyDocuments',
    };
    if (state.search.trim()) {
      $('empty-title').textContent = t('vault.noMatchTitle');
      $('empty-desc').textContent = t('vault.noMatchDescription');
    } else if (state.view === 'shared') {
      $('empty-title').textContent = t('shared.noneTitle');
      $('empty-desc').textContent = t('shared.noneDescription');
    } else if (state.view === 'trash') {
      $('empty-title').textContent = t('trash.emptyTitle');
      $('empty-desc').textContent = t('trash.emptyDesc');
    } else if (state.view === 'folder' && state.category === 'all') {
      $('empty-title').textContent = t('folder.emptyTitle');
      $('empty-desc').textContent = t('folder.emptyDesc');
    } else if (emptyMap[state.category]) {
      $('empty-title').textContent = t(emptyMap[state.category]);
      $('empty-desc').textContent = '';
    } else {
      $('empty-title').textContent = t('vault.emptyTitle');
      $('empty-desc').textContent = t('vault.emptyDescription');
    }
    $('select-all-items').checked = false;
    return;
  }

  table.hidden = false;
  empty.hidden = true;

  for (const item of rows) {
    const tr = document.createElement('tr');
    tr.dataset.itemId = item.id;
    if (state.selectedIds.has(item.id)) tr.classList.add('is-selected');

    // Checkbox cell
    const tdCheck = document.createElement('td');
    tdCheck.className = 'col-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedIds.has(item.id);
    cb.setAttribute('aria-label', t('list.selectItem', { title: item.title || extractHost(item) || '—' }));
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedIds.add(item.id);
      else state.selectedIds.delete(item.id);
      tr.classList.toggle('is-selected', cb.checked);
      updateSelectionBar();
      updateSelectAll(rows);
    });
    tdCheck.append(cb);

    // Title cell
    const tdTitle = document.createElement('td');
    tdTitle.className = 'col-title';
    const cell = document.createElement('div');
    cell.className = 'item-cell';
    const avatar = document.createElement('span');
    avatar.className = 'avatar-tile';
    const host = extractHost(item);
    if (OTHER_TYPES[item.type]) {
      avatar.classList.add(`type-${item.type}`);
    } else {
      // Without the picture of its website an item shows the badge of its kind.
      const showLetter = () => {
        avatar.replaceChildren();
        avatar.classList.add(item.passkeyOnly ? 'type-passkey' : 'type-password');
      };
      const tryChromeLocal = () => {
        const localUrl = chromeLocalFaviconUrl(item.url || item.websites?.[0] || '');
        if (!localUrl) return showLetter();
        setAvatarImage(avatar, localUrl, showLetter);
      };
      const cachedIcon = faviconCache.get(item.id);
      if (cachedIcon && VALID_FAVICON_RE.test(cachedIcon)) {
        setAvatarImage(avatar, cachedIcon, tryChromeLocal);
      } else if (faviconCache.has(item.id)) {
        tryChromeLocal();
      } else {
        showLetter();
        faviconCache.set(item.id, null);
        void sendBackgroundMessage('hirz:getFavicon', { id: item.id }).then((res) => {
          if ($('state-unlocked')?.hidden) return;
          if (res?.ok && typeof res.favicon === 'string' && VALID_FAVICON_RE.test(res.favicon)) {
            faviconCache.set(item.id, res.favicon);
            setAvatarImage(avatar, res.favicon, tryChromeLocal);
          } else {
            tryChromeLocal();
          }
        });
      }
    }
    const textWrap = document.createElement('div');
    textWrap.className = 'item-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'item-title';
    titleEl.textContent = item.title || host || '—';
    const subEl = document.createElement('span');
    subEl.className = 'item-subtitle';
    if (OTHER_TYPES[item.type]) subEl.textContent = t(OTHER_TYPES[item.type]);
    else subEl.textContent = item.username || host || '';
    textWrap.append(titleEl, subEl);
    cell.append(avatar, textWrap);
    tdTitle.append(cell);

    // Last Used cell
    const tdUsed = document.createElement('td');
    tdUsed.className = 'col-used';
    tdUsed.textContent = formatDate(state.lastUsed.get(item.id) || item.modifiedAt);

    // Folder cell
    const tdFolder = document.createElement('td');
    tdFolder.className = 'col-folder';
    tdFolder.textContent = folderNameById(item.folderId);

    // Actions cell
    const tdAct = document.createElement('td');
    tdAct.className = 'col-actions';
    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'icon-btn';
    menuBtn.hidden = item.type === 'sharedItem'; // The app opens and changes these.
    menuBtn.setAttribute('aria-label', t('full.colActions'));
    menuBtn.append(makeIcon('more'));
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openRowMenu(item.id, menuBtn);
    });
    tdAct.append(menuBtn);

    tr.append(tdCheck, tdTitle, tdUsed, tdFolder, tdAct);
    tr.addEventListener('click', () => void openDetail(item));
    body.append(tr);
  }

  updateSelectAll(rows);
}

function updateSelectAll(rows = filteredItems()) {
  const chosen = rows.filter((item) => state.selectedIds.has(item.id)).length;
  $('select-all-items').checked = chosen > 0 && chosen === rows.length;
  $('select-all-items').indeterminate = chosen > 0 && chosen < rows.length;
  $('vault-table').classList.toggle('is-selecting', chosen > 0);
}

function updateSelectionBar() {
  const count = state.selectedIds.size;
  const bar = $('vault-selection-bar');
  bar.hidden = count === 0;
  $('selection-count').textContent = t('full.selectedCount', { count });
}

function openRowMenu(itemId, anchor) {
  state.menuItemId = itemId;
  const item = [...state.items, ...state.trash].find((x) => x.id === itemId);
  const menu = $('row-menu');
  const isPassword = !item?.type || item.type === 'password';
  const isTrashed = Boolean(item?.trashed);
  menu.querySelector('[data-action="copy-user"]').hidden = !isPassword || isTrashed;
  menu.querySelector('[data-action="copy-pass"]').hidden = !isPassword || isTrashed;
  menu.querySelector('[data-action="copy-note"]').hidden = !item?.hasNotes || isTrashed;
  menu.querySelector('[data-action="open-url"]').hidden = !isPassword || !(item?.url || item?.websites?.[0]);
  menu.querySelector('[data-action="edit"]').hidden = isTrashed || !(isPassword || Object.hasOwn(ITEM_FIELDS, item.type));
  menu.querySelector('[data-action="move"]').hidden = isTrashed;
  menu.querySelector('[data-action="remove-folder"]').hidden = isTrashed || !item?.folderId;
  menu.querySelector('[data-action="trash"]').hidden = isTrashed;
  menu.querySelector('[data-action="restore"]').hidden = !isTrashed;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  const menuWidth = menu.offsetWidth || 190;
  const isRtl = document.documentElement.dir === 'rtl';
  menu.style.top = `${Math.min(globalThis.innerHeight - 220, rect.bottom + 6)}px`;
  if (isRtl) {
    menu.style.left = `${Math.max(12, rect.left)}px`;
    menu.style.right = 'auto';
  } else {
    menu.style.left = `${Math.max(12, rect.right - menuWidth)}px`;
    menu.style.right = 'auto';
  }
}

async function copySecretField(itemId, field) {
  const res = await sendBackgroundMessage('hirz:getItemField', { id: itemId, field });
  if (!res?.ok || typeof res.value !== 'string') {
    showToast(t(res?.errorKey || 'error.copy'));
    return;
  }
  await copyText(res.value, field === 'password' || field === 'totp');
  if (field === 'password' || field === 'username') {
    state.lastUsed.set(itemId, Date.now());
    void saveLastUsed(state.lastUsed);
  }
}

async function copyText(text, clearAfter = true) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('vault.copied'));
    if (clearAfter) {
      void sendBackgroundMessage('hirz:scheduleClipboardClear');
    }
  } catch {
    showToast(t('error.copy'));
  }
}

const otherItems = createOtherItems({
  $, t, language: () => state.lang, folders: () => state.folders, send: sendBackgroundMessage, unlocked: () => shell === 'unlocked',
  toast: showToast, copy: copyText, closeAll: closeAllOverlays, reload: loadVaultItems, showing: (id) => state.detailItem?.id === id,
});

async function openDetail(item) {
  closeAllOverlays();
  state.detailItem = item;
  state.detailPassword = null;
  state.detailRevealed = false;
  pingActivity();

  const host = extractHost(item);
  const heroAvatar = $('detail-initial').parentElement;
  applyAvatarTone(heroAvatar, host);
  for (const type of Object.keys(OTHER_TYPES)) heroAvatar.classList.toggle(`type-${type}`, item.type === type);
  $('detail-initial').textContent = (item.title || host || '?').trim().charAt(0).toUpperCase();
  $('detail-title').textContent = item.title || host || '—';
  $('detail-host').textContent = host;
  $('detail-fav').hidden = !item.favorite;
  const isPassword = !item.type || item.type === 'password';
  const isOther = Object.hasOwn(ITEM_FIELDS, item.type || '');
  $('detail-in-app').hidden = isPassword || (isOther && !item.trashed);
  $('detail-move-select').disabled = item.type === 'sharedItem' || Boolean(item.trashed);
  $('detail-trashed').hidden = !item.trashed;
  $('detail-email-warning').hidden = !item.undeliveredEmail;
  $('btn-detail-edit').hidden = Boolean(item.trashed) || !(isPassword || isOther);
  $('detail-row-username').hidden = !isPassword;
  $('detail-row-password').hidden = !isPassword;
  $('detail-health-card').hidden = !isPassword || Boolean(item.trashed);

  $('detail-username').textContent = item.username || '—';
  $('detail-password').textContent = '••••••••••••';
  $('btn-detail-reveal').setAttribute('aria-pressed', 'false');

  // Websites
  const sitesList = $('detail-websites');
  sitesList.replaceChildren();
  const sites = Array.isArray(item.websites) && item.websites.length
    ? item.websites
    : (item.url ? [item.url] : []);
  $('detail-websites-card').hidden = sites.length === 0;
  for (const site of sites) {
    const li = document.createElement('li');
    li.textContent = site;
    sitesList.append(li);
  }

  // Notes
  $('detail-notes-card').hidden = !item.hasNotes;
  if (item.hasNotes) {
    const notesRes = await sendBackgroundMessage('hirz:getItemField', { id: item.id, field: 'notes' });
    if (state.detailItem !== item) return;
    $('detail-notes').textContent = notesRes?.ok ? (notesRes.value || '') : '';
  }

  if (isOther && !item.trashed && !await otherItems.show(item.id)) return;

  // Move select
  const moveSelect = $('detail-move-select');
  moveSelect.replaceChildren();
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = t('full.noFolder');
  moveSelect.append(noneOpt);
  for (const folder of state.folders) {
    const opt = document.createElement('option');
    opt.value = folder.id;
    opt.textContent = folder.title || folder.id;
    moveSelect.append(opt);
  }
  moveSelect.value = item.folderId || '';

  // Health
  const healthBadge = $('detail-health');
  healthBadge.textContent = '…';
  void sendBackgroundMessage('hirz:getItemHealth', { id: item.id }).then((res) => {
    if (state.detailItem?.id !== item.id) return;
    const issues = ['weak', 'reused', 'old', 'unknownAge'].filter((key) => res?.health?.[key]);
    healthBadge.classList.toggle('is-bad', issues.some((key) => key !== 'unknownAge'));
    healthBadge.textContent = !res?.ok ? '' : (issues.length ? issues : ['strong']).map((key) => t(`health.${key}`)).join(' · ');
  });

  // TOTP
  $('detail-row-totp').hidden = !item.hasTotp;
  if (item.hasTotp) {
    await refreshTotp(item.id);
    if (state.detailItem !== item) return;
    state.totpTimer = setInterval(() => {
      if (!state.detailItem || state.detailItem.id !== item.id) {
        stopTotpTimer();
        return;
      }
      const remaining = Math.max(0, Math.ceil((state.totpExpiresAt - Date.now()) / 1000));
      $('detail-totp-timer').textContent = `${remaining}s`;
      $('detail-totp-bar').style.width = `${Math.min(100, (remaining / state.totpPeriod) * 100)}%`;
      if (remaining <= 0) void refreshTotp(item.id);
    }, 500);
  }

  $('detail-drawer').hidden = false;
  state.lastUsed.set(item.id, Date.now());
  void saveLastUsed(state.lastUsed);
}

async function refreshTotp(itemId) {
  const res = await sendBackgroundMessage('hirz:getTotpCode', { id: itemId });
  if (!res?.ok || state.detailItem?.id !== itemId) return;
  $('detail-totp-code').textContent = res.code || '••••••';
  state.totpPeriod = Number(res.period) || 30;
  state.totpExpiresAt = Date.now() + (Number(res.remaining) || state.totpPeriod) * 1000;
}

async function openEditor(itemId = null, password = '') {
  closeAllOverlays();
  state.editingId = itemId;
  $('item-editor-form').reset();
  $('editor-heading').textContent = itemId ? t('editor.editTitle') : t('editor.addTitle');

  if (itemId) {
    const res = await sendBackgroundMessage('hirz:getItemForEdit', { id: itemId });
    if (shell !== 'unlocked') return;
    if (!res?.ok || !res.item) {
      showToast(t(res?.errorKey || 'error.generic'));
      return;
    }
    const item = res.item;
    $('edit-title').value = item.title || '';
    $('edit-username').value = item.username || '';
    $('edit-password').value = item.password || '';
    $('edit-url').value = item.url || item.websites?.[0] || '';
    $('edit-totp').value = item.totp || '';
    $('edit-notes').value = item.notes || '';
    $('edit-favorite').checked = Boolean(item.favorite);
  }
  if (password) $('edit-password').value = password;
  $('editor-drawer').hidden = false;
  $('edit-title').focus();
}

function renderGeneratorOutput(value) {
  const out = $('gen-output');
  out.replaceChildren();
  for (const ch of value) {
    if (/[0-9]/.test(ch)) {
      const span = document.createElement('span');
      span.className = 'gen-digit';
      span.textContent = ch;
      out.append(span);
    } else {
      out.append(ch);
    }
  }
  const strength = value.length >= 18 ? 'strong' : value.length >= 12 ? 'fair' : 'weak';
  $('gen-strength-label').dataset.strength = strength;
  $('gen-strength-label').textContent = t(`generator.${strength}Long`);
}

async function regeneratePassword() {
  const length = Number($('gen-length').value) || 20;
  $('gen-length-val').textContent = String(length);
  if (state.genMode === 'memorable') {
    const words = Math.max(3, Math.min(8, Math.round(length / 5)));
    state.genValue = generatePassphrase({
      count: words,
      uppercase: $('gen-words-cap').checked,
      digits: $('gen-words-num').checked,
    });
    renderGeneratorOutput(state.genValue);
    return;
  }
  const res = await sendBackgroundMessage('hirz:generatePassword', {
    length,
    uppercase: $('gen-upper').checked,
    lowercase: $('gen-lower').checked,
    digits: $('gen-digits').checked,
    symbols: $('gen-symbols').checked,
  });
  if (res?.ok && typeof res.password === 'string') {
    state.genValue = res.password;
    renderGeneratorOutput(state.genValue);
  }
}

/** The first letters of the address, as in the app. */
function accountInitials() {
  const [first = 'H', second = ''] = Array.from(state.userEmail.split('@')[0].replace(/[^\p{L}\p{N}]/gu, ''));
  return first.toLocaleUpperCase() + second.toLocaleLowerCase();
}

/** The header always shows the letters. The account menu shows the photo when there is one. */
function renderTopProfileAvatar() {
  $('top-initials').textContent = accountInitials();
  $('account-email').textContent = state.userEmail;
  const avatar = $('account-avatar');
  avatar.textContent = accountInitials();
  if (state.avatarPhoto && VALID_AVATAR_RE.test(state.avatarPhoto)) setAvatarImage(avatar, state.avatarPhoto, () => { avatar.textContent = accountInitials(); });
}

function renderSettings() {
  const email = state.userEmail || '';
  $('settings-email').textContent = email;
  const versionEl = $('settings-version');
  if (versionEl) {
    versionEl.textContent = globalThis.chrome?.runtime?.getManifest?.()?.version || '0.1.0';
  }
  const avatarEl = $('settings-avatar');
  avatarEl.replaceChildren();
  if (state.avatarPhoto && VALID_AVATAR_RE.test(state.avatarPhoto)) {
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.src = state.avatarPhoto;
    img.alt = '';
    avatarEl.append(img);
  } else {
    avatarEl.textContent = accountInitials();
  }
  $('settings-lang').value = state.lang;
  $('settings-theme').value = state.theme;
  $('settings-autolock').value = String(state.autoLockMinutes);
  $('settings-passkeys').checked = state.passkeysEnabled;
  $('settings-autocopy-totp').checked = state.autoCopyTotp;
  updateSyncLabels();

  const bioRow = $('settings-biometric-row');
  if (bioRow) {
    $('settings-biometric-status').textContent = state.biometricEnabled
      ? t('settings.biometricOn')
      : t('settings.biometricOff');
    $('btn-settings-biometric').textContent = state.biometricEnabled
      ? t('settings.disable')
      : t('settings.enable');
    $('btn-settings-biometric').hidden = !state.biometricAvailable && !state.biometricEnabled;
  }
}

async function loadAvatar() {
  const res = await sendBackgroundMessage('hirz:getAvatar');
  if ($('state-unlocked')?.hidden) return;
  if (res?.ok && typeof res.photo === 'string' && VALID_AVATAR_RE.test(res.photo)) {
    state.avatarPhoto = res.photo;
  } else {
    state.avatarPhoto = null;
  }
  renderTopProfileAvatar();
  if (state.view === 'settings') renderSettings();
}

async function loadVaultItems() {
  const res = await sendBackgroundMessage('hirz:listItems', { passive: true });
  if (!res?.ok) {
    if (res?.errorKey === 'error.locked') void refreshState({ onlyChanges: true });
    return;
  }
  if (shell !== 'unlocked') return;
  const pwItems = Array.isArray(res.items) ? res.items : [];
  const otherItems = Array.isArray(res.otherItems) ? res.otherItems : [];
  state.items = [...pwItems, ...otherItems];
  state.folders = Array.isArray(res.folders) ? res.folders : [];
  state.trash = Array.isArray(res.trash) ? res.trash : [];
  state.shared = Array.isArray(res.shared) ? res.shared : [];
  state.hasSyncConflict = Boolean(res.hasSyncConflict);
  renderFolders();
  renderTable();
  updateSyncLabels();
  renderTopProfileAvatar();
  void loadAvatar();
}

function applyState(s) {
  if (!s) return;
  state.userEmail = s.email || s.userEmail || '';
  state.lastSyncedAt = s.lastSyncAt || null;
  state.pending = s.pending || null;
  state.passkeysEnabled = s.passkeysEnabled !== false;
  state.autoCopyTotp = s.autoCopyTotp !== false;
  if (Number.isFinite(s.autoLockMinutes)) state.autoLockMinutes = s.autoLockMinutes;
  state.biometricEnabled = Boolean(s.biometricEnabled);
  state.biometricAvailable = Boolean(s.biometricAvailable);
  state.biometricProvider = s.biometricProvider ?? null;
  state.biometricReady = state.biometricEnabled && (state.biometricProvider !== 'native' || Boolean(s.nativeBiometricReady));
  $('locked-email').textContent = state.userEmail;
  $('btn-biometric-unlock').hidden = !state.biometricEnabled;
}

let codeStepTimer;
function showCodeStep(on) {
  if ($('signin-code-form').hidden === !on) return;
  $('signin-code-form').hidden = !on;
  for (const part of [$('btn-google-signin'), $('signin-form'), document.querySelector('.auth-divider')]) part.hidden = on;
  $('signin-code').value = '';
  clearInterval(codeStepTimer);
  // The browser stops an idle background worker, and the started sign-in would be lost with it.
  if (on) {
    codeStepTimer = setInterval(() => void sendBackgroundMessage('hirz:getState').catch(() => {}), 20_000);
    $('signin-code').focus();
  }
}

async function askState() {
  // The worker may only just be starting. Until it answers, nobody is known to be signed out.
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await sendBackgroundMessage('hirz:getState');
    if (res?.ok) return res.state || res;
    await new Promise((resolve) => { setTimeout(resolve, 300); });
  }
  return null;
}

// One fingerprint prompt appears by itself when the page opens locked, and one after the auto-lock time ran out.
let promptDue = false;
let refreshing = Promise.resolve();

/**
 * Show what the shared session says, whichever page changed it. Calls wait for each other.
 * With `onlyChanges` an open vault is left as it is.
 */
function refreshState({ onlyChanges = false } = {}) {
  refreshing = refreshing.then(() => drawState(onlyChanges)).catch(() => {});
  return refreshing;
}

async function drawState(onlyChanges) {
  const s = await askState();
  const before = shell;
  const mode = !s?.signedIn ? 'signed-out' : s.unlocked ? 'unlocked' : 'locked';
  if (s) applyState(s);
  showCodeStep(mode === 'signed-out' && Boolean(s?.needsCode));
  if (onlyChanges && mode === before) {
    if (mode === 'unlocked' && state.view === 'settings') renderSettings();
    return;
  }
  setShellState(mode);
  if (mode === 'locked') {
    promptDue = before === 'loading' || (before === 'unlocked' && ['timeout', null].includes(s.lockReason));
    if (before === 'loading') promptFingerprint();
  }
  if (mode === 'unlocked') {
    setBanner($('unlock-error'), '');
    await loadVaultItems();
    if (shell === 'unlocked') applyHashView();
  }
}

/** After a timeout this waits for a sign of the person, so the prompt does not end before they are back. */
function promptFingerprint() {
  if (!promptDue || shell !== 'locked' || !state.biometricReady || !document.hasFocus()) return;
  promptDue = false;
  void handleBiometricUnlock();
}

let unlocking = null;
function handleBiometricUnlock() {
  unlocking ??= (async () => {
    const button = $('btn-biometric-unlock');
    const label = button.querySelector('[data-label]');
    setBanner($('unlock-error'), '');
    button.disabled = true;
    label.textContent = t('unlock.biometricBusy');
    try {
      const res = await unlockWithFingerprint(sendBackgroundMessage, state.biometricProvider);
      if (res.ok) await refreshState({ onlyChanges: true });
      else if (shell === 'locked') {
        setBanner($('unlock-error'), t(res.errorKey));
        $('unlock-password').focus();
      }
    } finally {
      button.disabled = false;
      label.textContent = t('unlock.biometricBtn');
      unlocking = null;
    }
  })();
  return unlocking;
}

async function lockVault() {
  await sendBackgroundMessage('hirz:lockVault');
  clearSensitiveDom();
  await refreshState({ onlyChanges: true });
}

function bindEvents() {
  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.code === 'KeyF' || e.key.toLowerCase() === 'f')) {
      if (!$('state-unlocked').hidden) {
        e.preventDefault();
        $('vault-search').focus();
        $('vault-search').select();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyL' && shell === 'unlocked') {
      e.preventDefault();
      if (!e.repeat) void lockVault();
    } else if (e.key === 'Escape') {
      closeAllOverlays();
    }
  });

  document.addEventListener('click', (e) => {
    const menu = $('row-menu');
    if (!menu.hidden && !menu.contains(e.target)) menu.hidden = true;
    const notif = $('notifications-popover');
    if (!notif.hidden && !notif.contains(e.target) && !$('btn-notifications').contains(e.target)) {
      notif.hidden = true;
      $('btn-notifications').setAttribute('aria-expanded', 'false');
    }
    const account = $('account-menu');
    if (!account.hidden && !account.contains(e.target) && !$('btn-top-profile').contains(e.target)) {
      account.hidden = true;
      $('btn-top-profile').setAttribute('aria-expanded', 'false');
    }
    if (!e.target.closest('[data-create="document"]') && !$('document-menu').contains(e.target)) $('document-menu').hidden = true;
    const createMenu = $('create-menu');
    if (createMenu && !createMenu.hidden && !createMenu.contains(e.target) && !$('btn-create-item')?.contains(e.target)) {
      createMenu.hidden = true;
      $('btn-create-item')?.setAttribute('aria-expanded', 'false');
    }
    const moreMenu = $('more-categories-menu');
    if (moreMenu && !moreMenu.hidden && !moreMenu.contains(e.target) && !$('btn-cat-more')?.contains(e.target)) {
      moreMenu.hidden = true;
      $('btn-cat-more')?.setAttribute('aria-expanded', 'false');
    }
  });

  // The popup, the auto-lock time and this page share one session.
  onSessionChanged(() => void refreshState({ onlyChanges: true }));
  const comeBack = async () => {
    if (document.visibilityState !== 'visible') return;
    await refreshState({ onlyChanges: true });
    promptFingerprint();
  };
  globalThis.addEventListener('focus', comeBack);
  document.addEventListener('visibilitychange', comeBack);
  document.addEventListener('pointermove', promptFingerprint);
  for (const type of ['pointerdown', 'keydown']) {
    document.addEventListener(type, () => {
      if (shell === 'unlocked') pingActivity();
      else promptFingerprint();
    }, true);
  }

  globalThis.addEventListener('hashchange', applyHashView);
  globalThis.addEventListener('pagehide', () => { clearSensitiveDom(); clearAvatarAndFavicons(); });
  globalThis.addEventListener('unload', () => { clearSensitiveDom(); clearAvatarAndFavicons(); });

  for (const [toggle, input] of EYES) {
    $(toggle).addEventListener('click', () => showSecret(toggle, input, $(input).type === 'password'));
  }

  // Sign in
  $('btn-google-signin').addEventListener('click', async () => {
    setBanner($('signin-error'), '');
    const res = await sendBackgroundMessage('hirz:signInWithGoogle');
    if (res?.needsCode) return showCodeStep(true);
    if (!res?.ok) return setBanner($('signin-error'), t(res?.errorKey || 'error.generic'));
    await refreshState();
  });

  $('signin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner($('signin-error'), '');
    const res = await sendBackgroundMessage('hirz:signIn', {
      email: $('signin-email').value.trim(),
      password: $('signin-password').value,
    });
    $('signin-password').value = '';
    if (res?.needsCode) return showCodeStep(true);
    if (!res?.ok) return setBanner($('signin-error'), t(res?.errorKey || 'error.syncCredentials'));
    await refreshState();
  });

  $('signin-code-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner($('signin-error'), '');
    const code = $('signin-code').value;
    $('signin-code').value = '';
    const res = await sendBackgroundMessage('hirz:signInCode', { code });
    if (!res?.ok) {
      showCodeStep(Boolean(res?.needsCode));
      return setBanner($('signin-error'), t(res?.errorKey || 'error.generic'));
    }
    await refreshState();
  });
  $('btn-signin-cancel').addEventListener('click', async () => {
    await sendBackgroundMessage('hirz:cancelSignIn');
    setBanner($('signin-error'), '');
    showCodeStep(false);
  });

  // Unlock
  $('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner($('unlock-error'), '');
    const masterPassword = $('unlock-password').value;
    const res = await sendBackgroundMessage('hirz:unlockVault', { masterPassword });
    $('unlock-password').value = '';
    if (!res?.ok) return setBanner($('unlock-error'), t(res?.errorKey || 'error.wrongMaster'));
    await refreshState({ onlyChanges: true });
  });

  // On a wide page the fingerprint stands under the main button, as in the app.
  const wide = matchMedia('(min-width: 900px)');
  const placeFingerprint = () => (wide.matches ? $('unlock-form') : $('unlock-error')).after($('btn-biometric-unlock'));
  wide.addEventListener('change', placeFingerprint);
  placeFingerprint();
  $('btn-biometric-unlock').addEventListener('click', () => {
    promptDue = false;
    void handleBiometricUnlock();
  });

  const handleSignOut = async () => {
    const res = await sendBackgroundMessage('hirz:signOut');
    if (res?.errorKey === 'error.pendingRebuild') {
      $('pending-dialog').hidden = false;
      $('pending-message').textContent = t('error.pendingRebuild');
      return;
    }
    await clearLastUsed();
    state.lastUsed.clear();
    clearSensitiveDom();
    await refreshState();
  };

  $('btn-locked-signout').addEventListener('click', handleSignOut);
  $('btn-sign-out').addEventListener('click', handleSignOut);
  $('btn-menu-signout').addEventListener('click', handleSignOut);

  // Topbar
  $('vault-search').addEventListener('input', (e) => {
    state.search = e.target.value;
    if (state.view === 'settings' || state.view === 'generator') setView('vault');
    else renderTable();
  });
  $('btn-settings-close').addEventListener('click', () => {
    const [view, folderId] = state.before;
    setView(view === 'folder' && !state.folders.some((folder) => folder.id === folderId) ? 'vault' : view, folderId);
    $('nav-settings').focus();
  });
  $('btn-top-profile').addEventListener('click', () => {
    const opening = $('account-menu').hidden;
    $('account-menu').hidden = !opening;
    $('btn-top-profile').setAttribute('aria-expanded', String(opening));
    if (opening) $('btn-top-lock').focus();
  });
  // What only the app can do opens there. A local build says so instead.
  const inApp = (hint) => {
    if (APP_URL) safeOpenUrl(APP_URL);
    else showToast(t(hint));
  };
  for (const card of document.querySelectorAll('[data-start-import]')) card.addEventListener('click', () => inApp('full.settingsImportHint'));
  $('btn-toggle-folders')?.addEventListener('click', () => {
    const btn = $('btn-toggle-folders');
    const list = $('folder-list');
    const expanded = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!expanded));
    list.hidden = expanded;
  });
  $('btn-change-master')?.addEventListener('click', () => inApp('full.settingsChangeMasterHint'));
  $('btn-settings-import')?.addEventListener('click', () => inApp('full.settingsImportHint'));
  $('btn-settings-export')?.addEventListener('click', () => inApp('full.settingsExportHint'));
  $('btn-toggle-autofill')?.addEventListener('click', () => {
    const btn = $('btn-toggle-autofill');
    const body = $('autofill-controls-body');
    const expanded = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!expanded));
    body.hidden = expanded;
  });
  $('btn-top-lock').addEventListener('click', lockVault);
  $('btn-notifications').addEventListener('click', () => {
    const pop = $('notifications-popover');
    const opening = pop.hidden;
    pop.hidden = !opening;
    $('btn-notifications').setAttribute('aria-expanded', String(opening));
    const list = $('notifications-list');
    list.replaceChildren();
    if (state.hasSyncConflict) {
      const li = document.createElement('li');
      li.textContent = t('error.syncConflict');
      list.append(li);
      $('notifications-empty').hidden = true;
    } else {
      $('notifications-empty').hidden = false;
    }
  });

  const handleSync = async () => {
    $('btn-top-sync').classList.add('is-spinning');
    const res = await sendBackgroundMessage('hirz:syncVault').finally(() => $('btn-top-sync').classList.remove('is-spinning'));
    if (!res?.ok) {
      showToast(t(res?.errorKey || 'error.sync'));
      return;
    }
    showToast(t('unlock.synced') || 'Synced');
    await refreshState();
  };
  $('btn-notifications-sync').addEventListener('click', handleSync);
  $('btn-sync-now').addEventListener('click', handleSync);
  $('btn-top-sync').addEventListener('click', handleSync);

  // Sidebar
  $('nav-vault').addEventListener('click', () => setView('vault'));
  $('nav-shared').addEventListener('click', () => setView('shared'));
  $('nav-trash').addEventListener('click', () => setView('trash'));
  $('nav-generator').addEventListener('click', () => setView('generator'));
  $('nav-settings').addEventListener('click', () => setView('settings'));
  $('btn-add-folder').addEventListener('click', () => {
    $('folder-name-input').value = '';
    $('folder-dialog').hidden = false;
    $('folder-dialog').querySelector('.modal-card')?.focus(); // As in the app: the name stays readable in the field until a press.
  });

  // Folder dialog
  $('btn-folder-cancel').addEventListener('click', () => {
    $('folder-dialog').hidden = true;
  });
  $('folder-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('folder-name-input').value.trim();
    if (!title) return;
    const res = await sendBackgroundMessage('hirz:createFolder', { title });
    if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
    $('folder-dialog').hidden = true;
    await loadVaultItems();
  });

  // Category tabs & More popover
  const activateCategory = (category, activeEl) => {
    state.category = category;
    document.querySelectorAll('.category-tab').forEach((el) => {
      const active = el === activeEl;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-selected', String(active));
    });
    const moreMenu = $('more-categories-menu');
    if (moreMenu) moreMenu.hidden = true;
    $('btn-cat-more')?.setAttribute('aria-expanded', 'false');
    renderTable();
  };
  document.querySelectorAll('.category-tab[data-category]').forEach((tab) => {
    tab.addEventListener('click', () => activateCategory(tab.dataset.category || 'all', tab));
  });
  $('btn-cat-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('more-categories-menu');
    const btn = $('btn-cat-more');
    const opening = menu.hidden;
    menu.hidden = !opening;
    btn.setAttribute('aria-expanded', String(opening));
    if (opening) {
      const rect = btn.getBoundingClientRect();
      menu.style.top = `${rect.bottom + 6}px`;
      menu.style.left = `${Math.max(12, rect.left)}px`;
      menu.style.right = 'auto';
    }
  });
  $('more-categories-menu')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-more-category]');
    if (!item) return;
    activateCategory(item.dataset.moreCategory, $('btn-cat-more'));
  });

  // Sorting
  document.querySelectorAll('.sort-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const col = btn.dataset.sort;
      if (state.sortBy === col) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      else {
        state.sortBy = col;
        state.sortDir = col === 'lastUsed' ? 'desc' : 'asc';
      }
      document.querySelectorAll('.sort-btn').forEach((el) => {
        if (el === btn) el.dataset.direction = state.sortDir === 'asc' ? 'up' : 'down';
        else delete el.dataset.direction;
      });
      renderTable();
    });
  });

  // Select all & bulk actions
  $('select-all-items').addEventListener('change', (e) => {
    const rows = filteredItems();
    if (e.target.checked) rows.forEach((item) => state.selectedIds.add(item.id));
    else state.selectedIds.clear();
    updateSelectionBar();
    renderTable();
  });
  $('btn-selection-clear').addEventListener('click', () => {
    state.selectedIds.clear();
    updateSelectionBar();
    renderTable();
  });
  $('btn-selection-move').addEventListener('click', async () => {
    const first = state.items.find((item) => state.selectedIds.has(item.id));
    if (first) await openDetail(first);
  });

  // Row context menu
  $('row-menu').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || !state.menuItemId) return;
    const item = [...state.items, ...state.trash].find((x) => x.id === state.menuItemId);
    $('row-menu').hidden = true;
    if (!item) return;
    const action = btn.dataset.action;
    if (action === 'copy-user') await copySecretField(item.id, 'username');
    else if (action === 'copy-pass') await copySecretField(item.id, 'password');
    else if (action === 'copy-note') await copySecretField(item.id, 'notes');
    else if (action === 'open-url') safeOpenUrl(item.url || item.websites?.[0] || '');
    else if (action === 'edit') await (Object.hasOwn(ITEM_FIELDS, item.type || '') ? otherItems.open(item.type, { id: item.id }) : openEditor(item.id));
    else if (action === 'move') await openDetail(item);
    else if (action === 'remove-folder') {
      const res = await sendBackgroundMessage('hirz:moveItem', { id: item.id, folderId: '' });
      if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
      showToast(t('full.removedFromFolder'));
      await loadVaultItems();
    } else if (action === 'trash') {
      const res = await sendBackgroundMessage('hirz:trashItem', { id: item.id });
      if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
      showToast(t('full.movedToTrash'));
      await loadVaultItems();
    } else if (action === 'restore') {
      const res = await sendBackgroundMessage('hirz:restoreItem', { id: item.id });
      if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
      showToast(t('full.restoredFromTrash'));
      await loadVaultItems();
    }
  });

  // Create item dropdown menu
  $('btn-create-item').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('create-menu');
    const opening = menu.hidden;
    menu.hidden = !opening;
    $('btn-create-item').setAttribute('aria-expanded', String(opening));
  });
  $('state-unlocked').addEventListener('click', (e) => {
    const choice = e.target.closest('[data-create]');
    if (!choice) return;
    $('create-menu').hidden = true;
    $('btn-create-item').setAttribute('aria-expanded', 'false');
    if (choice.dataset.create === 'password') void openEditor(null);
    else if (choice.dataset.create === 'document') otherItems.chooseDocument(choice.closest('#create-menu') ? $('btn-create-item') : choice);
    else void otherItems.open(choice.dataset.create, { folderId: state.activeFolderId || '' });
  });

  // Detail drawer
  $('btn-detail-close').addEventListener('click', closeAllOverlays);
  $('btn-detail-edit').addEventListener('click', () => {
    const item = state.detailItem;
    if (item) void (Object.hasOwn(ITEM_FIELDS, item.type || '') ? otherItems.open(item.type, { id: item.id }) : openEditor(item.id));
  });
  $('btn-detail-copy-user').addEventListener('click', () => {
    if (state.detailItem) void copySecretField(state.detailItem.id, 'username');
  });
  $('btn-detail-copy-pass').addEventListener('click', () => {
    if (state.detailItem) void copySecretField(state.detailItem.id, 'password');
  });
  $('btn-detail-copy-totp').addEventListener('click', () => {
    const code = $('detail-totp-code').textContent?.trim();
    if (code && !code.includes('•')) void copyText(code, true);
  });
  $('btn-detail-reveal').addEventListener('click', async () => {
    if (!state.detailItem) return;
    const btn = $('btn-detail-reveal');
    if (state.detailRevealed) {
      state.detailRevealed = false;
      $('detail-password').textContent = '••••••••••••';
      btn.setAttribute('aria-pressed', 'false');
      btn.querySelector('.eye-open').removeAttribute('hidden');
      btn.querySelector('.eye-closed').setAttribute('hidden', '');
      return;
    }
    if (!state.detailPassword) {
      const res = await sendBackgroundMessage('hirz:getItemField', { id: state.detailItem.id, field: 'password' });
      if (!res?.ok) return showToast(t(res?.errorKey || 'error.passwordUnavailable'));
      state.detailPassword = res.value || '';
    }
    state.detailRevealed = true;
    $('detail-password').textContent = state.detailPassword;
    btn.setAttribute('aria-pressed', 'true');
    btn.querySelector('.eye-open').setAttribute('hidden', '');
    btn.querySelector('.eye-closed').removeAttribute('hidden');
  });
  $('detail-move-select').addEventListener('change', async (e) => {
    if (!state.detailItem) return;
    const folderId = e.target.value || null;
    const res = await sendBackgroundMessage('hirz:moveItem', { id: state.detailItem.id, folderId });
    if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
    showToast(folderId ? t('move.done', { folder: folderNameById(folderId) }) : t('row.removeFolder'));
    await loadVaultItems();
  });

  // Editor drawer
  $('btn-editor-close').addEventListener('click', closeAllOverlays);
  $('btn-editor-cancel').addEventListener('click', closeAllOverlays);
  $('btn-edit-gen').addEventListener('click', async () => {
    const res = await sendBackgroundMessage('hirz:generatePassword', { length: 20, uppercase: true, lowercase: true, digits: true, symbols: true });
    if (res?.ok && res.password) {
      $('edit-password').value = res.password;
      showSecret('toggle-edit-password', 'edit-password', true);
    }
  });
  $('item-editor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showSecret('toggle-edit-password', 'edit-password', false);
    showSecret('toggle-edit-totp', 'edit-totp', false);
    const res = await sendBackgroundMessage('hirz:saveItem', {
      id: state.editingId || undefined,
      title: $('edit-title').value.trim(),
      username: $('edit-username').value.trim(),
      password: $('edit-password').value,
      url: $('edit-url').value.trim(),
      totp: $('edit-totp').value.trim(),
      notes: $('edit-notes').value,
      favorite: $('edit-favorite').checked,
    });
    if (!res?.ok) return showToast(t(res?.errorKey || 'error.generic'));
    closeAllOverlays();
    await loadVaultItems();
  });

  $('btn-other-close').addEventListener('click', closeAllOverlays);
  $('btn-other-cancel').addEventListener('click', closeAllOverlays);
  for (const kind of document.querySelectorAll('[data-document]')) {
    kind.addEventListener('click', () => void otherItems.open('document', { kind: kind.dataset.document, folderId: state.activeFolderId || '' }));
  }

  // Generator controls
  for (const mode of ['random', 'memorable']) {
    $(`gen-mode-${mode}`).addEventListener('click', () => {
      state.genMode = mode;
      for (const other of ['random', 'memorable']) {
        $(`gen-mode-${other}`).classList.toggle('is-active', other === mode);
        $(`gen-mode-${other}`).setAttribute('aria-pressed', String(other === mode));
      }
      for (const row of document.querySelectorAll('[data-gen]')) row.hidden = row.dataset.gen !== mode;
      void regeneratePassword();
    });
  }
  for (const id of ['gen-length', 'gen-upper', 'gen-lower', 'gen-digits', 'gen-symbols', 'gen-words-cap', 'gen-words-num']) {
    $(id).addEventListener('input', () => void regeneratePassword());
  }
  $('gen-save').addEventListener('click', () => void openEditor(null, state.genValue));
  $('gen-regenerate').addEventListener('click', () => void regeneratePassword());
  $('gen-copy').addEventListener('click', () => {
    if (state.genValue) void copyText(state.genValue, true);
  });

  // Settings
  const savePrefs = async () => {
    const language = $('settings-lang').value;
    const theme = $('settings-theme').value;
    const passkeysEnabled = $('settings-passkeys').checked;
    const autoCopyTotp = $('settings-autocopy-totp').checked;
    applyLanguage(language);
    applyTheme(theme);
    state.passkeysEnabled = passkeysEnabled;
    state.autoCopyTotp = autoCopyTotp;
    await savePopupPrefs({ language, theme });
    await sendBackgroundMessage('hirz:setPreferences', { language, theme, passkeysEnabled, autoCopyTotp });
  };
  for (const id of ['settings-lang', 'settings-theme', 'settings-passkeys', 'settings-autocopy-totp']) {
    $(id).addEventListener('change', () => void savePrefs());
  }
  $('settings-autolock').addEventListener('change', async (e) => {
    const minutes = Number(e.target.value) || 15;
    state.autoLockMinutes = minutes;
    await sendBackgroundMessage('hirz:setAutoLockMinutes', { minutes });
  });
  $('btn-settings-biometric').addEventListener('click', async () => {
    if (state.biometricEnabled) {
      await sendBackgroundMessage('hirz:disableBiometric');
    } else {
      showToast(t('settings.biometric') || 'Biometrics');
    }
    await refreshState();
  });

  // Pending dialog
  $('btn-pending-cancel').addEventListener('click', () => {
    $('pending-dialog').hidden = true;
    showSecret('toggle-pending-password', 'pending-password-input', false);
  });
  $('btn-pending-sync').addEventListener('click', async () => {
    const res = await sendBackgroundMessage('hirz:resolvePending', { action: 'sync' });
    if (!res?.ok) return setBanner($('pending-error'), t(res?.errorKey || 'error.sync'));
    $('pending-dialog').hidden = true;
    showSecret('toggle-pending-password', 'pending-password-input', false);
    await refreshState();
  });
}

async function init() {
  const prefs = await loadPopupPrefs();
  if (prefs?.language) applyLanguage(prefs.language);
  else applyLanguage('en');
  applyTheme(prefs?.theme || 'system');
  state.lastUsed = await loadLastUsed();
  bindEvents();
  await refreshState();
}

void init();
