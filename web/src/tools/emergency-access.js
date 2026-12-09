const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const ALLOWED_WAIT_DAYS = [1, 3, 7, 14, 30];
export const EMERGENCY_PBKDF2_ITERATIONS = 600_000;
export const EMERGENCY_KIT_FORMAT = 'hirz-emergency-v1';

const DAY_MS = 24 * 60 * 60 * 1000;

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

export function normalizeWaitDays(days) {
  const num = Number(days);
  return ALLOWED_WAIT_DAYS.includes(num) ? num : 7;
}

export function computeEmergencyGrantState(contact, now = Date.now()) {
  if (!contact || typeof contact !== 'object') {
    return { effectiveStatus: 'configured', remainingMs: 0, remainingDays: 0, isGranted: false };
  }
  const status = typeof contact.status === 'string' ? contact.status : 'configured';
  if (status === 'revoked') {
    return { effectiveStatus: 'revoked', remainingMs: 0, remainingDays: 0, isGranted: false };
  }
  if (status === 'granted') {
    return { effectiveStatus: 'granted', remainingMs: 0, remainingDays: 0, isGranted: true };
  }
  if (status === 'pending_grant') {
    const grantAfterAt = Number.isSafeInteger(contact.grantAfterAt) ? contact.grantAfterAt : 0;
    const remainingMs = Math.max(0, grantAfterAt - now);
    const isGranted = grantAfterAt > 0 && now >= grantAfterAt;
    return {
      effectiveStatus: isGranted ? 'granted' : 'pending_grant',
      remainingMs,
      remainingDays: Math.ceil(remainingMs / DAY_MS),
      isGranted,
    };
  }
  return {
    effectiveStatus: status === 'kit_issued' ? 'kit_issued' : 'configured',
    remainingMs: 0,
    remainingDays: 0,
    isGranted: false,
  };
}

export function initiateEmergencyGrantRequest(contact, now = Date.now()) {
  const waitDays = normalizeWaitDays(contact?.waitDays);
  const grantAfterAt = now + waitDays * DAY_MS;
  return {
    ...contact,
    waitDays,
    status: 'pending_grant',
    grantRequestedAt: now,
    grantAfterAt,
    modifiedAt: now,
  };
}

async function deriveEmergencyKey(passphrase, salt, usages) {
  const passBytes = encoder.encode(passphrase);
  try {
    const baseKey = await globalThis.crypto.subtle.importKey('raw', passBytes, 'PBKDF2', false, ['deriveKey']);
    return await globalThis.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: EMERGENCY_PBKDF2_ITERATIONS, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      usages,
    );
  } finally {
    passBytes.fill(0);
  }
}

export async function createEmergencyKit(recordsPayload, { contactEmail, permission = 'view', waitDays = 7, passphrase, now = Date.now() }) {
  const cleanEmail = typeof contactEmail === 'string' ? contactEmail.trim().slice(0, 254) : '';
  if (!cleanEmail) throw new Error('Emergency contact email is required');
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('Emergency kit passphrase must be at least 12 characters');
  }
  const cleanPermission = permission === 'takeover' ? 'takeover' : 'view';
  const cleanWaitDays = normalizeWaitDays(waitDays);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`${EMERGENCY_KIT_FORMAT}:${cleanEmail}:${cleanWaitDays}`);
  const inner = {
    format: EMERGENCY_KIT_FORMAT,
    contactEmail: cleanEmail,
    permission: cleanPermission,
    waitDays: cleanWaitDays,
    createdAt: now,
    records: Array.isArray(recordsPayload) ? recordsPayload : [],
  };
  const plaintext = encoder.encode(JSON.stringify(inner));
  try {
    const key = await deriveEmergencyKey(passphrase, salt, ['encrypt']);
    const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      key,
      plaintext,
    ));
    return JSON.stringify({
      format: EMERGENCY_KIT_FORMAT,
      contactEmail: cleanEmail,
      permission: cleanPermission,
      waitDays: cleanWaitDays,
      createdAt: now,
      kdf: 'PBKDF2-SHA256',
      iterations: EMERGENCY_PBKDF2_ITERATIONS,
      salt: toBase64(salt),
      iv: toBase64(iv),
      ciphertext: toBase64(ciphertext),
    }, null, 2);
  } finally {
    plaintext.fill(0);
    salt.fill(0);
  }
}

export async function openEmergencyKit(kitJson, passphrase) {
  const kit = typeof kitJson === 'string' ? JSON.parse(kitJson) : kitJson;
  if (!kit || kit.format !== EMERGENCY_KIT_FORMAT || typeof kit.salt !== 'string' ||
      typeof kit.iv !== 'string' || typeof kit.ciphertext !== 'string' || typeof kit.contactEmail !== 'string') {
    throw new Error('Invalid emergency kit format');
  }
  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Passphrase is required');
  }
  const cleanWaitDays = normalizeWaitDays(kit.waitDays);
  const salt = fromBase64(kit.salt);
  const iv = fromBase64(kit.iv);
  const ciphertext = fromBase64(kit.ciphertext);
  const aad = encoder.encode(`${EMERGENCY_KIT_FORMAT}:${kit.contactEmail}:${cleanWaitDays}`);
  let plaintext;
  try {
    const key = await deriveEmergencyKey(passphrase, salt, ['decrypt']);
    plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      key,
      ciphertext,
    ));
    const inner = JSON.parse(decoder.decode(plaintext));
    if (!inner || inner.format !== EMERGENCY_KIT_FORMAT || !Array.isArray(inner.records)) {
      throw new Error('Corrupt emergency kit payload');
    }
    return inner;
  } finally {
    salt.fill(0);
    if (plaintext) plaintext.fill(0);
  }
}
