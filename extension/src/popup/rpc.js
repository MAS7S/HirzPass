const POPUP_PREFS_KEY = 'hirz:popupPrefs';
const ALLOWED_LANGUAGES = new Set(['en', 'ar']);
const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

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

function sanitizePopupPrefs(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    language: ALLOWED_LANGUAGES.has(raw.language) ? raw.language : null,
    theme: ALLOWED_THEMES.has(raw.theme) ? raw.theme : null,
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
