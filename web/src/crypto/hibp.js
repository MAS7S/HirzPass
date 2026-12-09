const HIBP_PREFIX_RE = /^[0-9A-F]{5}$/;
const HIBP_HASH_RE = /^[0-9A-F]{40}$/;

/**
 * Computes an uppercase hex SHA-1 digest of the given byte array.
 * Callers are responsible for zeroing `bytes` in a `finally` block.
 */
export async function sha1Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function splitSha1Hash(hex) {
  const normalized = String(hex || '').trim().toUpperCase();
  if (!HIBP_HASH_RE.test(normalized)) throw new Error('Invalid SHA-1 digest.');
  return {
    prefix: normalized.slice(0, 5),
    suffix: normalized.slice(5),
  };
}

/**
 * Parses a Have I Been Pwned k-anonymity range response and returns the breach
 * count for `suffix`, or `0` if absent / padded.
 */
export function parseRangeResponse(text, suffix) {
  if (typeof text !== 'string' || typeof suffix !== 'string') return 0;
  const target = suffix.trim().toUpperCase();
  if (!/^[0-9A-F]{35}$/.test(target)) return 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const colon = rawLine.indexOf(':');
    if (colon !== 35) continue;
    if (rawLine.slice(0, 35).toUpperCase() !== target) continue;
    const count = Number.parseInt(rawLine.slice(colon + 1).trim(), 10);
    return Number.isSafeInteger(count) && count > 0 ? count : 0;
  }
  return 0;
}

/**
 * Queries Have I Been Pwned range API using strictly a 5-character SHA-1 prefix.
 * Neither the plaintext password nor the full hash ever leaves the device.
 */
export async function fetchHibpRange(prefix, fetchImpl = globalThis.fetch) {
  const normalized = String(prefix || '').trim().toUpperCase();
  if (!HIBP_PREFIX_RE.test(normalized)) {
    throw new Error('HIBP range query requires a 5-character uppercase hex prefix.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is unavailable.');
  }
  const response = await fetchImpl(`https://api.pwnedpasswords.com/range/${normalized}`, {
    method: 'GET',
    headers: { 'Add-Padding': 'true' },
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`HIBP range request failed (${response.status}).`);
  }
  return response.text();
}
