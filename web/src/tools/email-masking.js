export const DEFAULT_MASK_DOMAINS = ['hirzmask.app', 'relay.hirzpass.local'];

const ADJECTIVES = ['amber', 'cedar', 'coral', 'frost', 'jade', 'lunar', 'mist', 'olive', 'river', 'sage', 'solar', 'swift'];
const NOUNS = ['brook', 'cloud', 'crest', 'field', 'grove', 'harbor', 'leaf', 'orbit', 'peak', 'spark', 'stone', 'trail'];

export function isValidMaskDomain(domain) {
  if (typeof domain !== 'string') return false;
  const clean = domain.trim().toLowerCase();
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(clean);
}

export function sanitizeMaskPrefix(prefix) {
  if (typeof prefix !== 'string') return '';
  return prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 32);
}

export function generateMaskedEmail({ prefix = '', domain = DEFAULT_MASK_DOMAINS[0], randomBytes } = {}) {
  const cleanDomain = (typeof domain === 'string' ? domain.trim().toLowerCase() : '') || DEFAULT_MASK_DOMAINS[0];
  if (!isValidMaskDomain(cleanDomain)) {
    throw new Error('Invalid email masking domain');
  }
  const bytes = randomBytes instanceof Uint8Array && randomBytes.length >= 6
    ? randomBytes
    : globalThis.crypto.getRandomValues(new Uint8Array(6));

  const cleanPrefix = sanitizeMaskPrefix(prefix);
  const suffix = Array.from(bytes.subarray(2, 6), b => b.toString(16).padStart(2, '0')).join('');
  if (cleanPrefix) {
    return `${cleanPrefix}.${suffix}@${cleanDomain}`;
  }
  const adj = ADJECTIVES[bytes[0] % ADJECTIVES.length];
  const noun = NOUNS[bytes[1] % NOUNS.length];
  return `${adj}.${noun}.${suffix}@${cleanDomain}`;
}

export function sanitizeEmailMaskRecord(value) {
  if (!value || typeof value !== 'object') return null;
  const alias = typeof value.alias === 'string' ? value.alias.trim().toLowerCase().slice(0, 254) : '';
  if (!alias || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alias)) return null;
  return {
    type: 'emailMask',
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 200) : alias,
    alias,
    forwardTo: typeof value.forwardTo === 'string' ? value.forwardTo.trim().slice(0, 254) : '',
    website: typeof value.website === 'string' ? value.website.trim().slice(0, 512) : '',
    active: value.active !== false,
    notes: typeof value.notes === 'string' ? value.notes.slice(0, 2048) : '',
  };
}
