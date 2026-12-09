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
 * by dropping the oldest `passwordHistory` entries if necessary.
 */
export function trimRecordToSizeLimit(account, maxBytes = MAX_RECORD_PLAINTEXT_BYTES) {
  let candidate = account;
  let bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
  if (bytes <= maxBytes || !Array.isArray(candidate?.passwordHistory) || !candidate.passwordHistory.length) {
    return { account: candidate, byteLength: bytes };
  }
  const history = [...candidate.passwordHistory];
  candidate = { ...candidate, passwordHistory: history };
  while (bytes > maxBytes && history.length > 0) {
    history.pop();
    bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
  }
  return { account: candidate, byteLength: bytes };
}
