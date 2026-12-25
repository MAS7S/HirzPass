export const SESSION_CHANGED = 'hirz:sessionChanged';
const POPUP_PREFS_KEY = 'hirz:popupPrefs';
const ALLOWED_LANGUAGES = new Set(['en', 'ar']);
const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);
const ALLOWED_SORTS = new Set(['lastUsed', 'name', 'modified', 'favorites']);
const LAST_USED_KEY = 'hirz:popupLastUsed';
const LAST_USED_LIMIT = 500;
const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Send a typed RPC message to the MV3 background service worker.
 */
export async function sendBackgroundMessage(action, payload = {}) {
  if (typeof chrome === 'undefined' || !chrome?.runtime?.sendMessage) {
    return { ok: false, errorKey: 'error.generic' };
  }
  try {
    const response = await chrome.runtime.sendMessage({ action, ...payload });
    return response && typeof response === 'object' ? response : { ok: false, errorKey: 'error.generic' };
  } catch {
    return { ok: false, errorKey: 'error.generic' };
  }
}

/**
 * Call back when the shared session changed: another page of the extension or the auto-lock time did it.
 * Only the background worker counts, so a website cannot trigger it through a content script.
 */
export function onSessionChanged(listener) {
  globalThis.chrome?.runtime?.onMessage?.addListener?.((message, sender) => {
    if (message?.action === SESSION_CHANGED && !sender?.tab) listener();
  });
}

function sanitizePopupPrefs(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    language: ALLOWED_LANGUAGES.has(raw.language) ? raw.language : null,
    theme: ALLOWED_THEMES.has(raw.theme) ? raw.theme : null,
    sort: ALLOWED_SORTS.has(raw.sort) ? raw.sort : null,
  };
}

/**
 * Load non-sensitive UI preferences (language, theme).
 */
export async function loadPopupPrefs() {
  try {
    if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(POPUP_PREFS_KEY);
      return sanitizePopupPrefs(stored?.[POPUP_PREFS_KEY]);
    }
  } catch {
    // Fall back to localStorage below when running outside extension context.
  }
  try {
    const raw = globalThis.localStorage?.getItem(POPUP_PREFS_KEY);
    return raw ? sanitizePopupPrefs(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/**
 * Persist non-sensitive UI preferences (language, theme).
 */
export async function savePopupPrefs(prefs) {
  const safe = {
    language: ALLOWED_LANGUAGES.has(prefs?.language) ? prefs.language : 'en',
    theme: ALLOWED_THEMES.has(prefs?.theme) ? prefs.theme : 'system',
    sort: ALLOWED_SORTS.has(prefs?.sort) ? prefs.sort : 'lastUsed',
  };
  try {
    if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
      await chrome.storage.local.set({ [POPUP_PREFS_KEY]: safe });
      return safe;
    }
  } catch {
    // Fall back to localStorage below when running outside extension context.
  }
  try {
    globalThis.localStorage?.setItem(POPUP_PREFS_KEY, JSON.stringify(safe));
  } catch {
    // Ignore storage quota or disabled storage errors for UI prefs.
  }
  return safe;
}

/**
 * Load the popup's "last used" ordering: opaque record ids mapped to timestamps, no vault content.
 */
export async function loadLastUsed() {
  const result = new Map();
  try {
    if (typeof chrome === 'undefined' || !chrome?.storage?.local) return result;
    const stored = (await chrome.storage.local.get(LAST_USED_KEY))?.[LAST_USED_KEY];
    if (!stored || typeof stored !== 'object') return result;
    for (const [id, at] of Object.entries(stored)) {
      if (RECORD_ID.test(id) && Number.isSafeInteger(at) && at > 0) result.set(id, at);
    }
  } catch {
    // Ordering hints are optional.
  }
  return result;
}

/**
 * Persist the newest "last used" ordering hints, capped in size.
 */
export async function saveLastUsed(map) {
  try {
    if (typeof chrome === 'undefined' || !chrome?.storage?.local) return;
    const entries = [...map.entries()]
      .filter(([id, at]) => RECORD_ID.test(id) && Number.isSafeInteger(at))
      .sort((a, b) => b[1] - a[1])
      .slice(0, LAST_USED_LIMIT);
    await chrome.storage.local.set({ [LAST_USED_KEY]: Object.fromEntries(entries) });
  } catch {
    // Ordering hints are optional.
  }
}

export async function clearLastUsed() {
  try {
    if (typeof chrome !== 'undefined' && chrome?.storage?.local?.remove) {
      await chrome.storage.local.remove(LAST_USED_KEY);
    }
  } catch {
    // Ordering hints are optional.
  }
}
