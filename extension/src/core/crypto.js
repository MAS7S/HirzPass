import { usesUndeliveredEmail } from '../../../web/src/tools/undelivered-email.js';
import init, { VaultSession, generatePassword, newRecordId } from '../../../web/wasm/vault.js';
import { trimRecordToSizeLimit } from '../../../web/src/crypto/password-history.js';
import { VaultUiError } from '../../../web/src/errors.js';
import { parseTotp, verificationCode } from '../../../web/src/totp.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const RECORD_TYPES = new Set([
  'password', 'note', 'card', 'folder', 'contact', 'document',
  'sharedItem', 'emailMask', 'emergencyContact', 'attachmentChunk',
]);

export const ALLOWED_SECRET_FIELDS = new Set(['username', 'password', 'notes']);

let wasmReadyPromise = null;

/**
 * Lazily initialize the HirzPass WASM crypto module for MV3 Service Workers or Node tests.
 */
export async function initWasm(moduleOrPath) {
  if (!wasmReadyPromise) {
    const resolved = moduleOrPath !== undefined
      ? moduleOrPath
      : (typeof chrome !== 'undefined' && typeof chrome?.runtime?.getURL === 'function'
          ? chrome.runtime.getURL('vault_bg.wasm')
          : undefined);
    const initArg = resolved === undefined
      ? undefined
      : (resolved && typeof resolved === 'object' && Object.getPrototypeOf(resolved) === Object.prototype
          ? resolved
          : { module_or_path: resolved });
    wasmReadyPromise = init(initArg).catch(error => {
      wasmReadyPromise = null;
      throw error;
    });
  }
  return wasmReadyPromise;
}

/**
 * Map low-level WASM/crypto error messages to HirzPass i18n error keys.
 */
export function mapCryptoErrorKey(error, fallback = 'error.generic') {
  if (error instanceof VaultUiError) return error.key;
  const raw = error?.message ?? '';
  if (/^vault authentication failed$/.test(raw)) return 'error.wrongMaster';
  if (/at least 15/.test(raw)) return 'error.masterLength';
  if (/too large|length is out of range/.test(raw)) return 'error.inputLength';
  if (raw === 'Unsupported account format.') return 'error.unsupportedAccount';
  if (/encoding|invalid vault JSON|format version/.test(raw)) return 'error.invalidBackup';
  if (raw === 'vault is locked') return 'error.locked';
  return fallback;
}

function decodePrfSecret(prfSecret) {
  let bytes;
  if (prfSecret instanceof Uint8Array) {
    bytes = new Uint8Array(prfSecret);
    prfSecret.fill(0);
  } else if (Array.isArray(prfSecret)) {
    bytes = Uint8Array.from(prfSecret);
    prfSecret.fill(0);
  } else if (typeof prfSecret === 'string' && /^[A-Za-z0-9_-]+$/.test(prfSecret)) {
    const padded = prfSecret.replaceAll('-', '+').replaceAll('_', '/')
      .padEnd(Math.ceil(prfSecret.length / 4) * 4, '=');
    const binary = atob(padded);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  } else {
    throw new VaultUiError('passkey.failed');
  }
  if (bytes.byteLength !== 32) {
    bytes.fill(0);
    throw new VaultUiError('passkey.failed');
  }
  return bytes;
}

/**
 * Wrap the vault key using a 32-byte WebAuthn PRF secret and verified master password.
 * Always zeroes both password and PRF secret bytes in finally.
 */
export async function wrapPasskey(prfSecret, masterPassword, header) {
  if (!header || typeof header !== 'object') {
    throw new VaultUiError('error.missingLocal');
  }
  await initWasm();
  const prfBytes = decodePrfSecret(prfSecret);
  const passwordBytes = masterPassword instanceof Uint8Array
    ? masterPassword
    : encoder.encode(typeof masterPassword === 'string' ? masterPassword : '');
  try {
    return JSON.parse(VaultSession.wrapForPasskey(prfBytes, passwordBytes, JSON.stringify(header)));
  } finally {
    prfBytes.fill(0);
    passwordBytes.fill(0);
  }
}

/**
 * Unlock an in-memory VaultSession using a 32-byte WebAuthn PRF secret and wrapped passkey envelope.
 * Always zeroes PRF secret bytes in finally.
 */
export async function unlockSessionWithPasskey(prfSecret, header, envelope) {
  if (!header || typeof header !== 'object' || !envelope || typeof envelope !== 'object') {
    throw new VaultUiError('error.missingLocal');
  }
  await initWasm();
  const prfBytes = decodePrfSecret(prfSecret);
  try {
    return VaultSession.unlockWithPasskey(prfBytes, JSON.stringify(header), JSON.stringify(envelope));
  } finally {
    prfBytes.fill(0);
  }
}

/**
 * Unlock an in-memory VaultSession from a master password (string or Uint8Array) and header object.
 * Always zeroes password bytes in finally.
 */
export async function unlockSession(masterPassword, header) {
  if (!header || typeof header !== 'object') {
    throw new VaultUiError('error.missingLocal');
  }
  await initWasm();
  const passwordBytes = masterPassword instanceof Uint8Array
    ? masterPassword
    : encoder.encode(typeof masterPassword === 'string' ? masterPassword : '');
  try {
    return VaultSession.unlock(passwordBytes, JSON.stringify(header));
  } finally {
    passwordBytes.fill(0);
  }
}

/**
 * Lock and free an active VaultSession instance safely.
 */
export function lockSession(session) {
  if (!session) return;
  try {
    session.lock();
  } catch {
    // Ignore if already locked or freed.
  }
  try {
    session.free();
  } catch {
    // Ignore if already freed.
  }
}

/**
 * Open the encrypted vault name envelope using an unlocked VaultSession.
 */
export function openName(session, vaultId, nameEnvelope) {
  if (!session || !session.isUnlocked()) {
    throw new VaultUiError('error.locked');
  }
  if (!nameEnvelope) return '';
  const bytes = session.openRecord(vaultId, JSON.stringify(nameEnvelope));
  if (!bytes) return '';
  try {
    const parsed = JSON.parse(decoder.decode(bytes));
    const name = parsed?.vaultName;
    if (typeof name !== 'string' || !name.trim() || name.length > 60) {
      throw new Error('Invalid vault name.');
    }
    return name;
  } finally {
    bytes.fill(0);
  }
}

function readDecryptedRecord(session, id, envelope) {
  if (!session || !session.isUnlocked()) {
    throw new VaultUiError('error.locked');
  }
  const bytes = session.openRecord(id, JSON.stringify(envelope));
  if (!bytes) return null;
  try {
    const value = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || typeof value.title !== 'string' || !value.title.trim()) {
      throw new Error('Unsupported account format.');
    }
    return value;
  } finally {
    bytes.fill(0);
  }
}

// Worker-only. Tombstones and trashed accounts cannot participate in WebAuthn.
export function openSiteAccount(session, id, envelope) {
  const item = readDecryptedRecord(session, id, envelope);
  return item && !item.trashed && (!item.type || item.type === 'password') &&
    item.siteKey?.id && item.siteKey?.rp ? item : null;
}

/**
 * Open a record and return ONLY sanitized summary fields.
 * Never returns passwords, TOTP secrets, card numbers/codes/PINs, or notes.
 */
export function openRecordSummary(session, id, envelope) {
  const value = readDecryptedRecord(session, id, envelope);
  if (!value) return null;

  if (value.type === 'avatar') {
    return {
      id,
      type: 'avatar',
      title: 'Vault photo',
      username: '',
      url: '',
      websites: [],
      hasTotp: false,
      favorite: false,
      trashed: false,
      modifiedAt: 0,
    };
  }

  if (value.type === 'attachmentChunk') {
    return {
      id,
      type: 'attachmentChunk',
      title: 'Attachment chunk',
      username: '',
      url: '',
      websites: [],
      hasTotp: false,
      favorite: false,
      trashed: false,
      modifiedAt: 0,
    };
  }

  const type = RECORD_TYPES.has(value.type) ? value.type : 'password';
  return {
    id,
    type,
    title: value.title,
    undeliveredEmail: usesUndeliveredEmail(value),
    ...(value.siteKey?.id && value.siteKey?.rp && { hasSiteKey: true, passkeyOnly: !value.password }),
    username: typeof value.username === 'string' ? value.username : '',
    url: typeof value.url === 'string' ? value.url : '',
    websites: Array.isArray(value.websites)
      ? value.websites.filter(link => typeof link === 'string').slice(0, 6)
      : [],
    hasTotp: Boolean(typeof value.totp === 'string' && value.totp.trim()),
    favorite: value.favorite === true,
    trashed: value.trashed === true,
    folderId: typeof value.folderId === 'string' ? value.folderId : '',
    hasNotes: Boolean(typeof value.notes === 'string' && value.notes.trim()),
    modifiedAt: Number.isSafeInteger(value.modifiedAt) ? value.modifiedAt : 0,
  };
}

/**
 * Open an encrypted avatar record photo as a bounded data URL.
 */
export function openAvatarPhoto(session, id, envelope) {
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.type !== 'avatar' || typeof item.photo !== 'string') return '';
  if (item.photo.length > 30000) return '';
  if (!/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(item.photo)) return '';
  return item.photo;
}

/**
 * Open an optional locally cached/synced favicon stored inside a vault record.
 * Strictly allows raster base64 data URLs only (no SVG, no external URLs).
 */
export function openRecordFavicon(session, id, envelope) {
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.type === 'avatar' || item.type === 'attachmentChunk' || item.type === 'folder') return '';
  const raw = typeof item.favicon === 'string'
    ? item.favicon
    : (typeof item.icon === 'string' ? item.icon : '');
  if (!raw || raw.length > 16384) return '';
  if (!/^data:image\/(webp|png|jpeg|x-icon);base64,[A-Za-z0-9+/=]+$/.test(raw)) return '';
  return raw;
}

/**
 * Open a user record (password, note, card, contact, document) for non-destructive metadata updates (move/trash/restore).
 */
export function openRecordForUpdate(session, id, envelope) {
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.type === 'avatar' || item.type === 'attachmentChunk' || item.type === 'folder') {
    throw new VaultUiError('error.passwordUnavailable');
  }
  return item;
}

/**
 * Open a single allowed credential field ('username' | 'password' | 'notes') for an active, non-trashed item.
 */
export function openRecordField(session, id, envelope, field) {
  if (!ALLOWED_SECRET_FIELDS.has(field)) {
    throw new VaultUiError('error.unsupportedField');
  }
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.trashed === true || item.type === 'avatar' || item.type === 'attachmentChunk') {
    throw new VaultUiError('error.passwordUnavailable');
  }
  const value = item[field];
  return typeof value === 'string' ? value : '';
}

/**
 * Open full decrypted fields for an active password item when updating/editing in background or popup editor.
 */
export function openRecordFull(session, id, envelope) {
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.trashed === true || (item.type && item.type !== 'password')) {
    throw new VaultUiError('error.passwordUnavailable');
  }
  return item;
}

/**
 * Return sanitized editable fields for the popup Add/Edit form.
 */
export function openRecordForEdit(session, id, envelope) {
  const item = openRecordFull(session, id, envelope);
  return {
    id,
    title: item.title,
    username: typeof item.username === 'string' ? item.username : '',
    password: typeof item.password === 'string' ? item.password : '',
    url: typeof item.url === 'string' ? item.url : '',
    websites: Array.isArray(item.websites)
      ? item.websites.filter(link => typeof link === 'string').slice(0, 6)
      : [],
    totp: typeof item.totp === 'string' ? item.totp : '',
    notes: typeof item.notes === 'string' ? item.notes : '',
    folderId: typeof item.folderId === 'string' ? item.folderId : '',
    favorite: item.favorite === true,
  };
}

/**
 * Generate a live TOTP verification code + remaining countdown seconds without exposing the raw secret.
 */
export async function openRecordTotpCode(session, id, envelope, now = Date.now()) {
  const item = readDecryptedRecord(session, id, envelope);
  if (!item || item.trashed === true || item.type === 'avatar' || item.type === 'attachmentChunk') {
    throw new VaultUiError('totp.invalid');
  }
  const rawTotp = typeof item.totp === 'string' ? item.totp.trim() : '';
  if (!rawTotp) {
    throw new VaultUiError('totp.invalid');
  }

  let parsed;
  try {
    parsed = parseTotp(rawTotp);
  } catch {
    throw new VaultUiError('totp.invalid');
  }

  const code = await verificationCode(parsed, now);
  const periodMs = parsed.period * 1000;
  const remainingSeconds = Math.max(1, Math.ceil((periodMs - (now % periodMs)) / 1000));
  return {
    code,
    period: parsed.period,
    remainingSeconds,
  };
}

/**
 * Seal a password record into an authenticated envelope while respecting the 30 KiB plaintext budget.
 */
export function sealPasswordRecord(session, id, revision, accountData) {
  if (!session || !session.isUnlocked()) {
    throw new VaultUiError('error.locked');
  }
  const { account: fitted } = trimRecordToSizeLimit(accountData);
  const bytes = encoder.encode(JSON.stringify(fitted));
  try {
    return JSON.parse(session.sealRecord(id, revision, bytes));
  } finally {
    bytes.fill(0);
  }
}

export async function generateNewRecordId() {
  await initWasm();
  return newRecordId();
}

/**
 * Generate a cryptographically random password using the Rust WASM generator.
 */
export async function generatePasswordValue({
  length = 20,
  uppercase = true,
  lowercase = true,
  digits = true,
  symbols = true,
} = {}) {
  const len = Number(length);
  if (!Number.isInteger(len) || len < 8 || len > 64) {
    throw new VaultUiError('error.inputLength');
  }
  const useUpper = Boolean(uppercase);
  const useLower = Boolean(lowercase);
  const useDigits = Boolean(digits);
  const useSymbols = Boolean(symbols);
  if (!useUpper && !useLower && !useDigits && !useSymbols) {
    throw new VaultUiError('error.inputLength');
  }
  await initWasm();
  const bytes = generatePassword(len, useUpper, useLower, useDigits, useSymbols);
  try {
    return decoder.decode(bytes);
  } finally {
    bytes.fill(0);
  }
}
