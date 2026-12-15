const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const SHARE_PREFIX = 'hirzshare1.';
export const SHARE_PBKDF2_ITERATIONS = 600_000;
export const SHARE_MIN_PASSCODE_LENGTH = 12;
export const SHAREABLE_TYPES = new Set(['password', 'note', 'card', 'contact', 'document']);
export const SHARE_PERMISSIONS = new Set(['view', 'edit']);

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return fromBase64(padded);
}

function buildAad(shareId, permission, expiresAt) {
  return encoder.encode(`hirz-share-v1:${shareId}:${permission}:${expiresAt || 0}`);
}

function sanitizeSharePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid shared item payload');
  }
  const type = typeof payload.type === 'string' && SHAREABLE_TYPES.has(payload.type) ? payload.type : '';
  const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 200) : '';
  if (!type || !title) {
    throw new Error('Invalid shared item title or type');
  }
  const clean = { type, title };
  const stringKeys = [
    'username', 'password', 'url', 'notes', 'totp',
    'cardholder', 'cardNumber', 'expiry', 'cardCode', 'cardPin', 'cardPostal',
    'fullName', 'email', 'phone', 'street', 'unit', 'city', 'region', 'postal', 'country',
    'documentKind', 'documentNumber', 'issuingAuthority', 'documentIssueDate', 'documentExpiry', 'reminderDate',
  ];
  for (const key of stringKeys) {
    if (typeof payload[key] === 'string' && payload[key]) {
      clean[key] = payload[key].slice(0, 4096);
    }
  }
  if (Array.isArray(payload.websites)) {
    clean.websites = payload.websites.filter(w => typeof w === 'string' && w.trim()).slice(0, 6);
  }
  if (Number.isSafeInteger(payload.reminderDaysBefore) && payload.reminderDaysBefore >= 0) {
    clean.reminderDaysBefore = payload.reminderDaysBefore;
  }
  if (Array.isArray(payload.customFields)) {
    clean.customFields = payload.customFields
      .filter(f => f && typeof f.label === 'string' && f.label.trim() && typeof f.value === 'string')
      .slice(0, 16)
      .map(f => ({
        label: f.label.trim().slice(0, 80),
        value: f.value.slice(0, 512),
        secret: Boolean(f.secret),
        ...(f.type === 'date' && !f.secret && { type: 'date' }),
      }));
  }
  return clean;
}

async function derivePasscodeKey(passcode, salt, usages) {
  const passBytes = encoder.encode(passcode);
  try {
    const baseKey = await globalThis.crypto.subtle.importKey('raw', passBytes, 'PBKDF2', false, ['deriveKey']);
    return await globalThis.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: SHARE_PBKDF2_ITERATIONS, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      usages,
    );
  } finally {
    passBytes.fill(0);
  }
}

async function importRawShareKey(rawBytes, usages) {
  return await globalThis.crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM', length: 256 }, false, usages);
}

/**
 * Encrypts an item payload into a zero-knowledge portable share bundle.
 * Supports either a recipient passcode (PBKDF2) or an out-of-band 256-bit key.
 */
export async function createSharePackage(payload, options = {}) {
  const shareId = typeof options.shareId === 'string' && /^[a-f0-9]{16,64}$/i.test(options.shareId)
    ? options.shareId
    : toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16))).replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
  const senderEmail = typeof options.senderEmail === 'string' ? options.senderEmail.trim().slice(0, 254) : '';
  const recipientEmail = typeof options.recipientEmail === 'string' ? options.recipientEmail.trim().slice(0, 254) : '';
  const permission = SHARE_PERMISSIONS.has(options.permission) ? options.permission : 'view';
  const expiresAt = Number.isSafeInteger(options.expiresAt) && options.expiresAt > 0 ? options.expiresAt : 0;
  const createdAt = Number.isSafeInteger(options.createdAt) && options.createdAt > 0 ? options.createdAt : Date.now();
  const passcode = typeof options.passcode === 'string' ? options.passcode : '';
  if (passcode && passcode.length < SHARE_MIN_PASSCODE_LENGTH) {
    throw new Error(`Share passcode must be at least ${SHARE_MIN_PASSCODE_LENGTH} characters`);
  }
  const cleanPayload = sanitizeSharePayload(payload);

  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const aad = buildAad(shareId, permission, expiresAt);
  const inner = {
    v: 1,
    shareId,
    senderEmail,
    recipientEmail,
    permission,
    expiresAt,
    createdAt,
    payload: cleanPayload,
  };
  const plaintext = encoder.encode(JSON.stringify(inner));
  let rawKey;
  let salt;
  try {
    let cryptoKey;
    let mode;
    let shareKey = '';
    if (passcode) {
      mode = 'passcode';
      salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
      cryptoKey = await derivePasscodeKey(passcode, salt, ['encrypt']);
    } else {
      mode = 'key';
      rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
      shareKey = toBase64Url(rawKey);
      cryptoKey = await importRawShareKey(rawKey, ['encrypt']);
    }
    const sealed = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      cryptoKey,
      plaintext,
    ));
    const bundleObject = {
      v: 1,
      mode,
      shareId,
      permission,
      expiresAt,
      createdAt,
      ...(salt ? { salt: toBase64Url(salt) } : {}),
      iv: toBase64Url(iv),
      ciphertext: toBase64Url(sealed),
    };
    const packageBytes = encoder.encode(JSON.stringify(bundleObject));
    const packageText = SHARE_PREFIX + toBase64Url(packageBytes);
    return { packageText, shareKey, bundleObject };
  } finally {
    plaintext.fill(0);
    if (rawKey) rawKey.fill(0);
    if (salt) salt.fill(0);
  }
}

export function parseSharePackage(packageTextOrJson) {
  let obj;
  if (packageTextOrJson && typeof packageTextOrJson === 'object' && !Array.isArray(packageTextOrJson)) {
    obj = packageTextOrJson;
  } else {
    const raw = typeof packageTextOrJson === 'string' ? packageTextOrJson.trim() : '';
    if (!raw) throw new Error('Empty share package');
    if (raw.startsWith(SHARE_PREFIX)) {
      const jsonBytes = fromBase64Url(raw.slice(SHARE_PREFIX.length));
      obj = JSON.parse(decoder.decode(jsonBytes));
    } else {
      obj = JSON.parse(raw);
    }
  }
  if (!obj || obj.v !== 1 || !['passcode', 'key'].includes(obj.mode) ||
      typeof obj.shareId !== 'string' || !obj.shareId ||
      typeof obj.iv !== 'string' || typeof obj.ciphertext !== 'string') {
    throw new Error('Unsupported share package format');
  }
  if (!SHARE_PERMISSIONS.has(obj.permission)) {
    throw new Error('Invalid share permission');
  }
  return obj;
}

export async function openSharePackage(packageTextOrJson, secret, now = Date.now()) {
  const bundle = parseSharePackage(packageTextOrJson);
  const expiresAt = Number.isSafeInteger(bundle.expiresAt) && bundle.expiresAt > 0 ? bundle.expiresAt : 0;
  if (expiresAt > 0 && now > expiresAt) {
    throw new Error('Share package expired');
  }
  const secretValue = typeof secret === 'string' ? secret.trim() : '';
  if (!secretValue) throw new Error('Share secret is required');

  const iv = fromBase64Url(bundle.iv);
  const ciphertext = fromBase64Url(bundle.ciphertext);
  const aad = buildAad(bundle.shareId, bundle.permission, expiresAt);
  let rawKey;
  let plaintext;
  try {
    let cryptoKey;
    if (bundle.mode === 'passcode') {
      if (typeof bundle.salt !== 'string' || !bundle.salt) throw new Error('Missing KDF salt');
      cryptoKey = await derivePasscodeKey(secretValue, fromBase64Url(bundle.salt), ['decrypt']);
    } else {
      rawKey = fromBase64Url(secretValue);
      if (rawKey.byteLength !== 32) throw new Error('Invalid share key length');
      cryptoKey = await importRawShareKey(rawKey, ['decrypt']);
    }
    plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      cryptoKey,
      ciphertext,
    ));
    const inner = JSON.parse(decoder.decode(plaintext));
    if (!inner || inner.v !== 1 || inner.shareId !== bundle.shareId) {
      throw new Error('Share metadata mismatch');
    }
    const cleanPayload = sanitizeSharePayload(inner.payload);
    return {
      shareId: inner.shareId,
      senderEmail: typeof inner.senderEmail === 'string' ? inner.senderEmail : '',
      recipientEmail: typeof inner.recipientEmail === 'string' ? inner.recipientEmail : '',
      permission: SHARE_PERMISSIONS.has(inner.permission) ? inner.permission : 'view',
      expiresAt,
      createdAt: Number.isSafeInteger(inner.createdAt) ? inner.createdAt : 0,
      payload: cleanPayload,
    };
  } finally {
    if (rawKey) rawKey.fill(0);
    if (plaintext) plaintext.fill(0);
  }
}
