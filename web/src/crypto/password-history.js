export const MAX_PASSWORD_HISTORY = 15;
export const MAX_RECORD_PLAINTEXT_BYTES = 30 * 1024;

const encoder = new TextEncoder();

function cleanEmail(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, 254);
  return trimmed;
}

export function sanitizePasswordHistory(value) {
  if (!Array.isArray(value)) return [];
  const sanitized = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.password !== 'string' || !entry.password) continue;
    const changedAt = Number.isSafeInteger(entry.changedAt) && entry.changedAt >= 0 ? entry.changedAt : 0;
    const updatedByEmail = cleanEmail(entry.updatedByEmail);
    const clean = { password: entry.password, changedAt };
    if (updatedByEmail) clean.updatedByEmail = updatedByEmail;
    sanitized.push(clean);
    if (sanitized.length >= MAX_PASSWORD_HISTORY) break;
  }
  return sanitized;
}

/**
 * Prepends the previous password to `passwordHistory` when a password actually changed.
 */
export function appendPasswordHistory(previousPassword, previousHistory, nextPassword, changedAt = Date.now(), updatedByEmail = '') {
  const current = sanitizePasswordHistory(previousHistory);
  if (typeof previousPassword !== 'string' || !previousPassword || previousPassword === nextPassword) {
    return current;
  }
  const timestamp = Number.isSafeInteger(changedAt) && changedAt > 0 ? changedAt : Date.now();
  if (current[0]?.password === previousPassword && current[0]?.changedAt === timestamp) {
    return current;
  }
  const email = cleanEmail(updatedByEmail);
  const entry = { password: previousPassword, changedAt: timestamp };
  if (email) entry.updatedByEmail = email;
  return [entry, ...current].slice(0, MAX_PASSWORD_HISTORY);
}

/**
 * Ensures serialized record JSON stays within the encrypted record byte budget
 * by dropping the oldest `passwordHistory` entries and, if needed, clamping
 * multi-byte `notes` / `websites` to fit within `maxBytes`.
 */
export function trimRecordToSizeLimit(account, maxBytes = MAX_RECORD_PLAINTEXT_BYTES) {
  let candidate = account;
  let bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
  if (bytes <= maxBytes) {
    return { account: candidate, byteLength: bytes };
  }
  if (Array.isArray(candidate?.passwordHistory) && candidate.passwordHistory.length) {
    const history = [...candidate.passwordHistory];
    candidate = { ...candidate, passwordHistory: history };
    while (bytes > maxBytes && history.length > 0) {
      history.pop();
      bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
    }
  }
  if (bytes > maxBytes && typeof candidate?.notes === 'string' && candidate.notes.length) {
    let low = 0;
    let high = candidate.notes.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const trial = { ...candidate, notes: candidate.notes.slice(0, mid) };
      if (encoder.encode(JSON.stringify(trial)).byteLength <= maxBytes) low = mid;
      else high = mid - 1;
    }
    let end = low;
    if (end > 0 && end < candidate.notes.length) {
      const code = candidate.notes.charCodeAt(end - 1);
      if (code >= 0xD800 && code <= 0xDBFF) end--;
    }
    candidate = { ...candidate, notes: candidate.notes.slice(0, end) };
    bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
  }
  if (bytes > maxBytes && Array.isArray(candidate?.websites) && candidate.websites.length) {
    const websites = [...candidate.websites];
    candidate = { ...candidate, websites };
    while (bytes > maxBytes && websites.length > 0) {
      websites.pop();
      bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
    }
  }
  return { account: candidate, byteLength: bytes };
}
