import { VaultUiError } from '../errors.js';

export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ITEMS = 5000;

const LIMITS = {
  title: 200,
  username: 512,
  password: 1024,
  url: 2048,
  totp: 2048,
  notes: 4096,
  folderName: 200,
  cardholder: 200,
  cardNumber: 26,
  expiry: 7,
  cardCode: 4,
  cardPin: 12,
  cardPostal: 20,
};

const TITLE_ALIASES = ['title', 'name', 'account', 'service', 'site', 'website_name'];
const URL_ALIASES = ['url', 'website', 'uri', 'origin', 'login_uri', 'hostname', 'domain', 'web_address', 'web site', 'website address'];
const USERNAME_ALIASES = ['username', 'user', 'email', 'login', 'login_username', 'account_name', 'user_name', 'user name', 'login name'];
const PASSWORD_ALIASES = ['password', 'pass', 'pwd', 'login_password', 'secret'];
const NOTES_ALIASES = ['note', 'notes', 'comment', 'comments', 'extra', 'description'];
const TOTP_ALIASES = ['totp', 'otpauth', 'otpurl', 'otpsecret'];
const FOLDER_ALIASES = ['folder', 'grouping', 'group', 'category', 'vault'];
const FAVORITE_ALIASES = ['favorite', 'favourite', 'fav'];

function clamp(value, max) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Decodes raw file bytes into text, supporting UTF-8 (with or without BOM)
 * and UTF-16LE / UTF-16BE exports commonly produced on Windows/Excel.
 */
export function decodeImportBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 4 && bytes.byteLength % 2 === 0) {
    const sample = Math.min(bytes.byteLength, 64);
    let evenZero = 0;
    let oddZero = 0;
    for (let i = 0; i < sample; i += 2) {
      if (bytes[i] === 0) evenZero++;
      if (bytes[i + 1] === 0) oddZero++;
    }
    const pairs = sample / 2;
    if (oddZero >= pairs / 2 && evenZero === 0) return new TextDecoder('utf-16le').decode(bytes);
    if (evenZero >= pairs / 2 && oddZero === 0) return new TextDecoder('utf-16be').decode(bytes);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function detectCsvDelimiter(firstLine) {
  const candidates = [',', ';', '\t'];
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inQuotes && firstLine[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && Object.hasOwn(counts, ch)) {
      counts[ch]++;
    }
  }
  let best = ',';
  let bestCount = counts[','];
  for (const delim of candidates.slice(1)) {
    if (counts[delim] > bestCount) {
      best = delim;
      bestCount = counts[delim];
    }
  }
  return best;
}

/**
 * Parses RFC-4180 CSV/TSV text into an array of string rows, handling BOM,
 * Excel `sep=` directives, `,` / `;` / `\t` delimiters, CRLF/LF, quoted fields,
 * and escaped double quotes.
 */
export function parseCsv(input) {
  if (typeof input !== 'string') throw new VaultUiError('import.invalidFile');
  let text = input.charCodeAt(0) === 0xFEFF ? input.slice(1) : input;
  text = text.replace(/^(?:[ \t]*\r?\n)+/, '');
  if (!text.trim()) return [];

  let forcedDelimiter = '';
  const firstNewline = text.search(/\r?\n/);
  const firstLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  const sepMatch = firstLine.match(/^\s*sep=([,;\t])\s*$/i);
  if (sepMatch) {
    forcedDelimiter = sepMatch[1];
    text = firstNewline === -1 ? '' : text.slice(firstNewline).replace(/^\r?\n/, '');
    text = text.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (!text.trim()) return [];
  }

  const headerEnd = text.search(/\r?\n/);
  const headerLine = headerEnd === -1 ? text : text.slice(0, headerEnd);
  const delimiter = forcedDelimiter || detectCsvDelimiter(headerLine);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) throw new VaultUiError('import.invalidFile');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length && rows[rows.length - 1].every(cell => cell === '')) {
    rows.pop();
  }
  return rows;
}

function hostFromUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(candidate).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function deriveTitle(name, url, username) {
  const cleaned = String(name || '').trim();
  if (cleaned) return clamp(cleaned, LIMITS.title);
  const host = hostFromUrl(url);
  if (host) return clamp(host, LIMITS.title);
  const user = String(username || '').trim();
  if (user) return clamp(user, LIMITS.title);
  return 'Imported account';
}

function splitUris(raw) {
  if (typeof raw !== 'string') return { url: '', websites: [] };
  const parts = raw
    .split(/[\r\n,]+/)
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => clamp(item, LIMITS.url));
  return {
    url: parts[0] ?? '',
    websites: parts.slice(1, 7),
  };
}

function normalizePasswordItem({
  title, url, websites = [], username, password, totp, notes, folderName, favorite = false, passwordChangedAt = 0,
}) {
  return {
    type: 'password',
    passwordChangedAt,
    title: deriveTitle(title, url, username),
    url: clamp(String(url || '').trim(), LIMITS.url),
    websites: websites.slice(0, 6).map(value => clamp(String(value || '').trim(), LIMITS.url)).filter(Boolean),
    username: clamp(String(username || '').trim(), LIMITS.username),
    password: clamp(String(password ?? ''), LIMITS.password),
    totp: clamp(String(totp || '').trim(), LIMITS.totp),
    notes: clamp(String(notes ?? ''), LIMITS.notes),
    folderName: clamp(String(folderName || '').trim(), LIMITS.folderName),
    favorite: Boolean(favorite),
    cardholder: '',
    cardNumber: '',
    expiry: '',
    cardCode: '',
    cardPin: '',
    cardPostal: '',
  };
}

function normalizeNoteItem({ title, notes, folderName, favorite = false }) {
  return {
    type: 'note',
    title: clamp(String(title || '').trim() || 'Imported note', LIMITS.title),
    url: '',
    websites: [],
    username: '',
    password: '',
    totp: '',
    notes: clamp(String(notes ?? ''), LIMITS.notes),
    folderName: clamp(String(folderName || '').trim(), LIMITS.folderName),
    favorite: Boolean(favorite),
    cardholder: '',
    cardNumber: '',
    expiry: '',
    cardCode: '',
    cardPin: '',
    cardPostal: '',
  };
}

function normalizeCardItem({
  title, cardholder, cardNumber, expiry, cardCode, notes, folderName, favorite = false,
}) {
  return {
    type: 'card',
    title: clamp(String(title || '').trim() || 'Imported card', LIMITS.title),
    url: '',
    websites: [],
    username: '',
    password: '',
    totp: '',
    notes: clamp(String(notes ?? ''), LIMITS.notes),
    folderName: clamp(String(folderName || '').trim(), LIMITS.folderName),
    favorite: Boolean(favorite),
    cardholder: clamp(String(cardholder || '').trim(), LIMITS.cardholder),
    cardNumber: clamp(String(cardNumber || '').trim(), LIMITS.cardNumber),
    expiry: clamp(String(expiry || '').trim(), LIMITS.expiry),
    cardCode: clamp(String(cardCode || '').trim(), LIMITS.cardCode),
    cardPin: '',
    cardPostal: '',
  };
}

function headerIndexMap(headerRow) {
  const map = new Map();
  headerRow.forEach((cell, idx) => {
    const normalized = String(cell || '').trim().toLowerCase();
    if (normalized && !map.has(normalized)) map.set(normalized, idx);
  });
  return map;
}

function hasAnyHeader(headers, aliases) {
  return aliases.some(alias => headers.has(alias));
}

function getAnyCell(headers, row, aliases) {
  for (const alias of aliases) {
    const idx = headers.get(alias);
    if (idx !== undefined) {
      const value = row[idx];
      if (value !== undefined && value !== '') return value;
    }
  }
  return '';
}

/**
 * Detects import format from file name and contents.
 * Returns 'bitwarden-json' | 'bitwarden-csv' | 'chrome-csv'.
 */
export function detectImportFormat(fileName, text) {
  if (typeof text !== 'string' || !text.trim()) throw new VaultUiError('import.invalidFile');
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  const lowerName = String(fileName || '').toLowerCase();

  if (trimmed.startsWith('{') || trimmed.startsWith('[') || lowerName.endsWith('.json')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (lowerName.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        throw new VaultUiError('import.invalidFile');
      }
      parsed = null;
    }
    if (parsed && typeof parsed === 'object') {
      if (parsed.encrypted === true || Array.isArray(parsed.items)) return 'bitwarden-json';
      throw new VaultUiError('import.unsupportedFormat');
    }
  }

  const rows = parseCsv(text);
  if (!rows.length) throw new VaultUiError('import.invalidFile');
  const headers = headerIndexMap(rows[0]);
  if (headers.has('login_uri') || headers.has('login_username') || headers.has('login_password')) {
    return 'bitwarden-csv';
  }
  if (hasAnyHeader(headers, PASSWORD_ALIASES) &&
    (hasAnyHeader(headers, URL_ALIASES) || hasAnyHeader(headers, TITLE_ALIASES) || hasAnyHeader(headers, USERNAME_ALIASES))) {
    return 'chrome-csv';
  }
  throw new VaultUiError('import.unsupportedFormat');
}

export function parseChromeCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { format: 'chrome-csv', items: [], skippedUnsupported: 0 };
  const headers = headerIndexMap(rows[0]);
  if (!hasAnyHeader(headers, PASSWORD_ALIASES) ||
    (!hasAnyHeader(headers, URL_ALIASES) && !hasAnyHeader(headers, TITLE_ALIASES) && !hasAnyHeader(headers, USERNAME_ALIASES))) {
    throw new VaultUiError('import.unsupportedFormat');
  }
  const items = [];
  let skippedUnsupported = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.every(cell => !String(cell || '').trim())) continue;
    const name = getAnyCell(headers, row, TITLE_ALIASES);
    // KeePassXC puts every folder under Root, and RoboForm starts it with a slash.
    const folderName = getAnyCell(headers, row, FOLDER_ALIASES).replace(/^(?:root(?=\/|$))?\/?/i, '');
    const favorite = ['1', 'true', 'yes'].includes(getAnyCell(headers, row, FAVORITE_ALIASES).trim().toLowerCase());
    const type = getAnyCell(headers, row, ['type']).trim().toLowerCase();
    // LastPass writes a note as an account with this address, and Proton Pass names the type.
    if (type === 'note' || getAnyCell(headers, row, ['url']).trim() === 'http://sn') {
      items.push(normalizeNoteItem({ title: name, notes: getAnyCell(headers, row, NOTES_ALIASES), folderName, favorite }));
      if (items.length > MAX_IMPORT_ITEMS) throw new VaultUiError('import.tooManyItems');
      continue;
    }
    if (['alias', 'creditcard', 'credit_card', 'identity'].includes(type)) {
      skippedUnsupported++;
      continue;
    }
    const { url, websites } = splitUris(getAnyCell(headers, row, URL_ALIASES));
    const username = getAnyCell(headers, row, USERNAME_ALIASES);
    const password = getAnyCell(headers, row, PASSWORD_ALIASES);
    const notes = getAnyCell(headers, row, NOTES_ALIASES);
    if (!name && !url && !username && !password) continue;
    const totp = getAnyCell(headers, row, TOTP_ALIASES);
    items.push(normalizePasswordItem({ title: name, url, websites, username, password, totp, notes, folderName, favorite }));
    if (items.length > MAX_IMPORT_ITEMS) throw new VaultUiError('import.tooManyItems');
  }
  return { format: 'chrome-csv', items, skippedUnsupported };
}

/** Keeper writes no names above its columns: folder, title, login, password, address, notes, shared folder, then its own fields. */
export function parseKeeperCsv(text) {
  const rows = parseCsv(text);
  const items = [];
  for (const row of rows) {
    if (row.every(cell => !String(cell || '').trim())) continue;
    const [folder = '', title = '', username = '', password = '', address = '', notes = '', shared = ''] = row;
    const folderName = folder || shared;
    if (!username && !password && !address) {
      items.push(normalizeNoteItem({ title, notes, folderName }));
    } else {
      const totp = row.slice(7).find(cell => /^otpauth:\/\//i.test(cell)) ?? '';
      items.push(normalizePasswordItem({ title, ...splitUris(address), username, password, totp, notes, folderName }));
    }
    if (items.length > MAX_IMPORT_ITEMS) throw new VaultUiError('import.tooManyItems');
  }
  return { format: 'keeper-csv', items, skippedUnsupported: 0 };
}

export function parseBitwardenCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { format: 'bitwarden-csv', items: [], skippedUnsupported: 0 };
  const headers = headerIndexMap(rows[0]);
  if (!headers.has('login_password') && !headers.has('login_username') && !headers.has('login_uri')) {
    throw new VaultUiError('import.unsupportedFormat');
  }
  const get = (row, key) => {
    const idx = headers.get(key);
    return idx === undefined ? '' : (row[idx] ?? '');
  };
  const items = [];
  let skippedUnsupported = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.every(cell => !String(cell || '').trim())) continue;
    const type = String(get(row, 'type') || 'login').trim().toLowerCase();
    const folderName = get(row, 'folder') || get(row, 'collections');
    const favRaw = String(get(row, 'favorite')).trim().toLowerCase();
    const favorite = favRaw === '1' || favRaw === 'true';
    const title = get(row, 'name');
    const notes = get(row, 'notes');

    if (type === 'note') {
      items.push(normalizeNoteItem({ title, notes, folderName, favorite }));
    } else if (type === 'login' || !type) {
      const { url, websites } = splitUris(get(row, 'login_uri'));
      const username = get(row, 'login_username');
      const password = get(row, 'login_password');
      const totp = get(row, 'login_totp');
      items.push(normalizePasswordItem({
        title, url, websites, username, password, totp, notes, folderName, favorite,
      }));
    } else {
      skippedUnsupported++;
    }
    if (items.length > MAX_IMPORT_ITEMS) throw new VaultUiError('import.tooManyItems');
  }
  return { format: 'bitwarden-csv', items, skippedUnsupported };
}

function formatBitwardenExpiry(expMonth, expYear) {
  const month = String(expMonth || '').trim().padStart(2, '0');
  const yearRaw = String(expYear || '').trim();
  const year = yearRaw.length === 4 ? yearRaw.slice(2) : yearRaw;
  if (!month || month === '00' || !year) return '';
  return `${month}/${year}`;
}

/**
 * When a Bitwarden password was last changed: the day it replaced an older one,
 * or else the last edit of the item, which is never earlier than the change.
 */
function bitwardenPasswordDate(entry) {
  const replaced = (Array.isArray(entry.passwordHistory) ? entry.passwordHistory : []).map(old => old?.lastUsedDate);
  const dates = values => values.map(value => (typeof value === 'string' ? Date.parse(value) : 0)).filter(time => time > 0);
  return Math.max(0, ...dates(replaced)) || dates([entry.revisionDate])[0] || 0;
}

export function parseBitwardenJson(text) {
  let data;
  try {
    data = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    throw new VaultUiError('import.invalidFile');
  }
  if (!data || typeof data !== 'object') throw new VaultUiError('import.invalidFile');
  if (data.encrypted === true) throw new VaultUiError('import.encryptedUnsupported');
  if (!Array.isArray(data.items)) throw new VaultUiError('import.unsupportedFormat');

  const folderNames = new Map();
  if (Array.isArray(data.folders)) {
    for (const folder of data.folders) {
      if (folder && typeof folder.id === 'string' && typeof folder.name === 'string' && folder.name.trim()) {
        folderNames.set(folder.id, folder.name.trim());
      }
    }
  }

  const items = [];
  let skippedUnsupported = 0;
  for (const entry of data.items) {
    if (!entry || typeof entry !== 'object') continue;
    const folderName = typeof entry.folderId === 'string' ? (folderNames.get(entry.folderId) ?? '') : '';
    const favorite = entry.favorite === true;
    const title = typeof entry.name === 'string' ? entry.name : '';
    const notes = typeof entry.notes === 'string' ? entry.notes : '';

    if (entry.type === 1) {
      const uris = Array.isArray(entry.login?.uris)
        ? entry.login.uris.map(u => (typeof u?.uri === 'string' ? u.uri.trim() : '')).filter(Boolean)
        : [];
      items.push(normalizePasswordItem({
        title,
        url: uris[0] ?? '',
        websites: uris.slice(1, 7),
        username: entry.login?.username ?? '',
        password: entry.login?.password ?? '',
        totp: entry.login?.totp ?? '',
        notes,
        folderName,
        favorite,
        passwordChangedAt: bitwardenPasswordDate(entry),
      }));
    } else if (entry.type === 2) {
      items.push(normalizeNoteItem({ title, notes, folderName, favorite }));
    } else if (entry.type === 3) {
      const card = entry.card ?? {};
      items.push(normalizeCardItem({
        title,
        cardholder: card.cardholderName ?? '',
        cardNumber: card.number ?? '',
        expiry: formatBitwardenExpiry(card.expMonth, card.expYear),
        cardCode: card.code ?? '',
        notes,
        folderName,
        favorite,
      }));
    } else {
      skippedUnsupported++;
    }
    if (items.length > MAX_IMPORT_ITEMS) throw new VaultUiError('import.tooManyItems');
  }
  return { format: 'bitwarden-json', items, skippedUnsupported };
}

export function parseImportFile(text, { fileName = '', format = 'auto' } = {}) {
  const chosen = format && format !== 'auto' ? format : detectImportFormat(fileName, text);
  if (chosen === 'chrome-csv') return parseChromeCsv(text);
  if (chosen === 'keeper-csv') {
    // A table that has names above its columns says more than the order does.
    const headers = headerIndexMap(parseCsv(text)[0] ?? []);
    return hasAnyHeader(headers, PASSWORD_ALIASES) && hasAnyHeader(headers, TITLE_ALIASES) ? parseChromeCsv(text) : parseKeeperCsv(text);
  }
  if (chosen === 'bitwarden-csv') return parseBitwardenCsv(text);
  if (chosen === 'bitwarden-json') return parseBitwardenJson(text);
  throw new VaultUiError('import.unsupportedFormat');
}

/**
 * Classifies incoming parsed items against active (non-trashed, non-conflicted) vault summaries.
 * Matches passwords by (normalized host, username) or (title, username),
 * and notes/cards by (type, title).
 */
export function detectImportDuplicates(incomingItems, existingRows, defaultAction = 'skip') {
  const action = ['skip', 'update', 'create'].includes(defaultAction) ? defaultAction : 'skip';
  const byHostUser = new Map();
  const byTitleUser = new Map();
  const byTypeTitle = new Map();

  for (const row of existingRows) {
    const info = row?.info;
    if (!info || info.trashed || row.conflict || info.type === 'folder' || info.type === 'avatar') continue;
    const type = info.type || 'password';
    const titleKey = String(info.title || '').trim().toLowerCase();
    const userKey = String(info.username || '').trim().toLowerCase();

    if (type === 'password') {
      const urls = [info.url, ...(info.websites ?? [])].filter(Boolean);
      for (const link of urls) {
        const host = hostFromUrl(link);
        if (host) {
          const key = `${host}\0${userKey}`;
          if (!byHostUser.has(key)) byHostUser.set(key, row);
        }
      }
      if (titleKey) {
        const key = `${titleKey}\0${userKey}`;
        if (!byTitleUser.has(key)) byTitleUser.set(key, row);
      }
    } else if (titleKey) {
      const key = `${type}\0${titleKey}`;
      if (!byTypeTitle.has(key)) byTypeTitle.set(key, row);
    }
  }

  return incomingItems.map((item, index) => {
    let duplicateOf = null;
    let matchReason = null;
    const titleKey = String(item.title || '').trim().toLowerCase();
    const userKey = String(item.username || '').trim().toLowerCase();

    if (item.type === 'password') {
      for (const link of [item.url, ...(item.websites ?? [])].filter(Boolean)) {
        const host = hostFromUrl(link);
        if (host && byHostUser.has(`${host}\0${userKey}`)) {
          duplicateOf = byHostUser.get(`${host}\0${userKey}`);
          matchReason = 'urlUsername';
          break;
        }
      }
      if (!duplicateOf && titleKey && byTitleUser.has(`${titleKey}\0${userKey}`)) {
        duplicateOf = byTitleUser.get(`${titleKey}\0${userKey}`);
        matchReason = 'titleUsername';
      }
    } else if (titleKey && byTypeTitle.has(`${item.type}\0${titleKey}`)) {
      duplicateOf = byTypeTitle.get(`${item.type}\0${titleKey}`);
      matchReason = 'title';
    }

    return {
      index,
      item,
      duplicateOf,
      matchReason,
      resolution: duplicateOf ? action : 'create',
    };
  });
}

/**
 * Clears temporary parsed plaintext strings and arrays from memory immediately
 * after import completion, cancellation, or vault lock.
 */
export function clearParsedImports(entries) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    const item = entry?.item ?? entry;
    if (!item || typeof item !== 'object') continue;
    for (const key of Object.keys(item)) {
      if (typeof item[key] === 'string') item[key] = '';
      else if (Array.isArray(item[key])) item[key].length = 0;
    }
    if (entry && typeof entry === 'object' && entry.item) {
      entry.item = null;
      entry.duplicateOf = null;
    }
  }
  entries.length = 0;
}
