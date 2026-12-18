import { VaultUiError } from '../../../web/src/errors.js';

export const VAULT_CACHE_KEY = 'hirz:vaultCache';
export const PREFS_KEY = 'hirz:prefs';

export const DEFAULT_AUTO_LOCK_MINUTES = 5;
export const ALLOWED_AUTO_LOCK_MINUTES = [1, 5, 15, 30];

const ALLOWED_LANGUAGES = new Set(['en', 'ar']);
const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const FORBIDDEN_SECRET_KEYS = new Set([
  'masterPassword',
  'password',
  'secret',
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
]);

function assertNoForbiddenKeys(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new VaultUiError('error.localSyncFormat');
    }
  }
}

function assertBase64Url(value, minLength = 16) {
  if (typeof value !== 'string' || value.length < minLength || !BASE64URL_RE.test(value)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return value;
}

function assertExactKeys(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new VaultUiError('error.localSyncFormat');
    }
  }
}

const HEADER_KEYS = new Set(['version', 'vaultId', 'salt', 'nonce', 'ciphertext']);
const ENVELOPE_KEYS = new Set(['version', 'revision', 'nonce', 'ciphertext']);
const BIOMETRIC_ENVELOPE_KEYS = new Set(['version', 'nonce', 'ciphertext']);
const BIOMETRIC_KEYS = new Set(['vaultId', 'credentialId', 'salt', 'envelope', 'provider']);
const CURSOR_KEYS = new Set(['seconds', 'nanoseconds']);
const FRAME_KEYS = new Set(['envelope', 'updatedAt']);
const RECORD_KEYS = new Set(['id', ...FRAME_KEYS, 'conflict']);
const OUTBOX_KEYS = new Set(['id', 'revision', 'envelope', 'parent']);

export function validateHeader(header) {
  if (header === null || header === undefined) return null;
  if (typeof header !== 'object' || Array.isArray(header)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(header);
  assertExactKeys(header, HEADER_KEYS);
  if (header.version !== 1 || typeof header.vaultId !== 'string' || !/^[0-9a-f]{32}$/.test(header.vaultId)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return {
    version: 1,
    vaultId: header.vaultId,
    salt: assertBase64Url(header.salt, 20),
    nonce: assertBase64Url(header.nonce, 30),
    ciphertext: assertBase64Url(header.ciphertext, 60),
  };
}

export function validateEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(envelope);
  assertExactKeys(envelope, ENVELOPE_KEYS);
  if (envelope.version !== 1 || !Number.isSafeInteger(envelope.revision) || envelope.revision < 1) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return {
    version: 1,
    revision: envelope.revision,
    nonce: assertBase64Url(envelope.nonce, 30),
    ciphertext: assertBase64Url(envelope.ciphertext, 20),
  };
}

export function validateNameEnvelope(nameEnvelope) {
  if (nameEnvelope === null || nameEnvelope === undefined) return null;
  return validateEnvelope(nameEnvelope);
}

export function validateBiometric(biometric) {
  if (biometric === null || biometric === undefined) return null;
  if (typeof biometric !== 'object' || Array.isArray(biometric)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(biometric);
  assertExactKeys(biometric, BIOMETRIC_KEYS);
  if (typeof biometric.vaultId !== 'string' || !/^[0-9a-f]{32}$/.test(biometric.vaultId)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  const envelope = biometric.envelope;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(envelope);
  assertExactKeys(envelope, BIOMETRIC_ENVELOPE_KEYS);
  if (envelope.version !== 1) {
    throw new VaultUiError('error.localSyncFormat');
  }
  if (biometric.provider !== undefined && biometric.provider !== 'webauthn' && biometric.provider !== 'native') {
    throw new VaultUiError('error.localSyncFormat');
  }
  return {
    vaultId: biometric.vaultId,
    credentialId: assertBase64Url(biometric.credentialId, 16),
    salt: assertBase64Url(biometric.salt, 40),
    ...(biometric.provider ? { provider: biometric.provider } : {}),
    envelope: {
      version: 1,
      nonce: assertBase64Url(envelope.nonce, 30),
      ciphertext: assertBase64Url(envelope.ciphertext, 60),
    },
  };
}

function validateCursor(cursor) {
  if (cursor === null || cursor === undefined) return null;
  if (typeof cursor !== 'object' || Array.isArray(cursor)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(cursor);
  assertExactKeys(cursor, CURSOR_KEYS);
  if (
    !Number.isSafeInteger(cursor.seconds) || cursor.seconds < 0 ||
    !Number.isSafeInteger(cursor.nanoseconds) || cursor.nanoseconds < 0
  ) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return {
    seconds: cursor.seconds,
    nanoseconds: cursor.nanoseconds,
  };
}

function validateAccount(account) {
  if (account === null || account === undefined) return null;
  if (typeof account !== 'object' || Array.isArray(account)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(account);
  return {
    uid: typeof account.uid === 'string' ? account.uid.slice(0, 128) : '',
    email: typeof account.email === 'string' ? account.email.slice(0, 254) : '',
    cloud: typeof account.cloud === 'string' ? account.cloud.slice(0, 256) : '',
    lastSyncAt: Number.isSafeInteger(account.lastSyncAt) && account.lastSyncAt >= 0 ? account.lastSyncAt : 0,
  };
}

function validateRecordEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(row);
  assertExactKeys(row, RECORD_KEYS);
  if (typeof row.id !== 'string' || !row.id || row.id.length > 128) {
    throw new VaultUiError('error.localSyncFormat');
  }
  const envelope = validateEnvelope(row.envelope);
  const updatedAt = row.updatedAt !== undefined ? validateCursor(row.updatedAt) : null;
  const record = { id: row.id, envelope, ...(updatedAt && { updatedAt }) };
  if (row.conflict !== undefined) {
    const conflict = row.conflict;
    if (!conflict || typeof conflict !== 'object' || Array.isArray(conflict)) {
      throw new VaultUiError('error.localSyncFormat');
    }
    assertExactKeys(conflict, FRAME_KEYS);
    const timestamp = validateCursor(conflict.updatedAt);
    record.conflict = { envelope: validateEnvelope(conflict.envelope), ...(timestamp && { updatedAt: timestamp }) };
  }
  return record;
}

function validateOutboxEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(entry);
  assertExactKeys(entry, OUTBOX_KEYS);
  if (typeof entry.id !== 'string' || !entry.id || entry.id.length > 128) {
    throw new VaultUiError('error.localSyncFormat');
  }
  if (!Number.isSafeInteger(entry.revision) || entry.revision < 1) {
    throw new VaultUiError('error.localSyncFormat');
  }
  const envelope = validateEnvelope(entry.envelope);
  if (entry.revision !== envelope.revision) throw new VaultUiError('error.localSyncFormat');
  const parent = entry.parent === null || entry.parent === undefined
    ? null
    : validateEnvelope(entry.parent);
  return {
    id: entry.id,
    revision: entry.revision,
    envelope,
    parent,
  };
}

function validateVaultCache(cache) {
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(cache);

  const rawRecords = Array.isArray(cache.records) ? cache.records : [];
  const seen = new Set();
  const records = [];
  for (const row of rawRecords) {
    const validated = validateRecordEntry(row);
    if (seen.has(validated.id)) continue;
    seen.add(validated.id);
    records.push(validated);
  }

  let outbox;
  if (cache.outbox !== undefined) {
    if (!Array.isArray(cache.outbox)) {
      throw new VaultUiError('error.localSyncFormat');
    }
    outbox = cache.outbox.map(validateOutboxEntry);
  }

  const header = validateHeader(cache.header);
  const biometric = validateBiometric(cache.biometric);
  return {
    account: validateAccount(cache.account),
    header,
    nameEnvelope: validateNameEnvelope(cache.nameEnvelope),
    cursor: validateCursor(cache.cursor),
    records,
    biometric: biometric && header && biometric.vaultId === header.vaultId ? biometric : null,
    ...(outbox && outbox.length ? { outbox } : {}),
    ...(outbox?.length && cache.recoveryOnly === true ? { recoveryOnly: true } : {}),
  };
}

function validatePrefs(prefs) {
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
    throw new VaultUiError('error.localSyncFormat');
  }
  assertNoForbiddenKeys(prefs);
  const autoLockMinutes = ALLOWED_AUTO_LOCK_MINUTES.includes(prefs.autoLockMinutes)
    ? prefs.autoLockMinutes
    : DEFAULT_AUTO_LOCK_MINUTES;
  const language = ALLOWED_LANGUAGES.has(prefs.language) ? prefs.language : 'en';
  const theme = ALLOWED_THEMES.has(prefs.theme) ? prefs.theme : 'system';
  return { autoLockMinutes, language, theme, autoCopyTotp: prefs.autoCopyTotp !== false, passkeysEnabled: prefs.passkeysEnabled !== false };
}

function defaultBackend() {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) {
    throw new Error('chrome.storage.local is unavailable.');
  }
  return storage;
}

export async function loadVaultCache(backend = defaultBackend()) {
  const result = await backend.get(VAULT_CACHE_KEY);
  const raw = result?.[VAULT_CACHE_KEY];
  if (!raw) return null;
  return validateVaultCache(raw);
}

export async function saveVaultCache(cache, backend = defaultBackend()) {
  const validated = validateVaultCache(cache);
  await backend.set({ [VAULT_CACHE_KEY]: validated });
  return validated;
}

export async function clearVaultCache(backend = defaultBackend()) {
  await backend.remove(VAULT_CACHE_KEY);
}

export async function saveBiometricEnrollment(biometric, backend = defaultBackend()) {
  const current = await loadVaultCache(backend);
  if (!current?.header) {
    throw new VaultUiError('error.missingLocal');
  }
  const validated = validateBiometric(biometric);
  if (!validated || validated.vaultId !== current.header.vaultId) {
    throw new VaultUiError('error.localSyncFormat');
  }
  return saveVaultCache({ ...current, biometric: validated }, backend);
}

export async function clearBiometricEnrollment(backend = defaultBackend()) {
  const current = await loadVaultCache(backend);
  if (!current) return null;
  return saveVaultCache({ ...current, biometric: null }, backend);
}

export async function loadPrefs(backend = defaultBackend()) {
  const result = await backend.get(PREFS_KEY);
  const raw = result?.[PREFS_KEY];
  if (!raw) {
    return {
      autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
      language: 'en',
      theme: 'system',
      passkeysEnabled: true,
      autoCopyTotp: true,
    };
  }
  return validatePrefs(raw);
}

export async function savePrefs(prefs, backend = defaultBackend()) {
  const validated = validatePrefs(prefs);
  await backend.set({ [PREFS_KEY]: validated });
  return validated;
}
