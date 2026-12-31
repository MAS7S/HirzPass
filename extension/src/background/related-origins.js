import { parse } from 'tldts';

// WebAuthn asks for at least five names. Chrome allows the same number.
const MAX_LABELS = 5;
const MAX_BYTES = 256 * 1024;

/**
 * https://www.w3.org/TR/webauthn-3/#sctn-validating-relation-origin
 * The same rules as listsOrigin in PasskeyRelatedOrigins.kt. Both are tested with related-origins.json.
 */
function listsOrigin(origins, origin) {
  if (!origin.startsWith('https://') || !Array.isArray(origins) || origins.some(item => typeof item !== 'string')) return false;
  const seen = new Set();
  for (const item of origins) {
    let url;
    try { url = new URL(item); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol)) continue;
    // tldts also takes endings that nobody registered, like `.lan`. Android does not.
    const { domainWithoutSuffix: label, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
    if (!label || !(isIcann || isPrivate) || (!seen.has(label) && seen.size >= MAX_LABELS)) continue;
    if (url.origin === origin) return true;
    seen.add(label);
  }
  return false;
}

async function readShort(response) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > MAX_BYTES) {
      void reader.cancel().catch(() => {});
      throw new Error('Too long');
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * One company can use one passkey on several websites. [rp] lists them itself, and without a clear answer this is false.
 * Only the background worker may do this: scripts/build-extension.mjs gives every page of the extension a stricter policy.
 */
export async function isRelatedOrigin(rp, origin, signal) {
  try {
    const limit = AbortSignal.timeout(5000);
    const response = await fetch(`https://${rp}/.well-known/webauthn`, {
      credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', headers: { Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || type !== 'application/json') return false;
    return listsOrigin(JSON.parse(await readShort(response))?.origins, origin);
  } catch { return false; }
}
