import { parseTotp, verificationCode } from '../totp.js';
import { contactFields, documentFields, documentTypes } from '../item-types.js';
import { parseRangeResponse, sha1Hex, splitSha1Hash } from './hibp.js';
import { sanitizePasswordHistory, trimRecordToSizeLimit } from './password-history.js';
import init, { VaultSession, generatePassword, newRecordId } from '../../wasm/vault.js';

const ready = init();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
let vault;

function seal(id, revision, account) {
  const { account: fitted } = trimRecordToSizeLimit(account);
  const bytes = encoder.encode(JSON.stringify(fitted));
  try {
    return JSON.parse(vault.sealRecord(id, revision, bytes));
  } finally {
    bytes.fill(0);
  }
}

function read(id, envelope, source = vault) {
  const bytes = source.openRecord(id, JSON.stringify(envelope));
  if (!bytes) return null;
  try {
    const value = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value.title !== 'string' || !value.title.trim()) {
      throw new Error('Unsupported account format.');
    }
    if (value.type === 'avatar') {
      return { type: 'avatar', title: 'Vault photo', photo: /^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(value.photo) ? value.photo : '' };
    }
    return {
      type: ['password', 'note', 'card', 'folder', 'contact', 'document'].includes(value.type) ? value.type : 'password',
      ...Object.fromEntries(Object.keys({ ...contactFields, ...documentFields }).map(key => [key, typeof value[key] === 'string' ? value[key] : ''])),
      documentKind: documentTypes.includes(value.documentKind) ? value.documentKind : 'other',
      favorite: value.favorite === true,
      trashed: value.trashed === true,
      trashedAt: Number.isSafeInteger(value.trashedAt) && value.trashedAt >= 0 ? value.trashedAt : 0,
      folderId: typeof value.folderId === 'string' ? value.folderId : '',
      modifiedAt: Number.isSafeInteger(value.modifiedAt) ? value.modifiedAt : 0,
      passwordChangedAt: Number.isSafeInteger(value.passwordChangedAt) ? value.passwordChangedAt : 0,
      passwordHistory: sanitizePasswordHistory(value.passwordHistory),
      cardholder: typeof value.cardholder === 'string' ? value.cardholder : '',
      cardNumber: typeof value.cardNumber === 'string' ? value.cardNumber : '',
      expiry: typeof value.expiry === 'string' ? value.expiry : '',
      cardPin: typeof value.cardPin === 'string' ? value.cardPin : '',
      cardPostal: typeof value.cardPostal === 'string' ? value.cardPostal : '',
      cardCode: typeof value.cardCode === 'string' ? value.cardCode : '',
      title: value.title,
      ...(value.siteKey ? { siteKey: value.siteKey } : {}),
      androidApps: Array.isArray(value.androidApps) ? value.androidApps.filter(app =>
        app && typeof app.pkg === 'string' && typeof app.signature === 'string').map(app => ({
        pkg: app.pkg, signature: app.signature, label: typeof app.label === 'string' ? app.label : '',
        icon: /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(app.icon ?? '') ? app.icon : '',
      })) : [],
      androidPackage: typeof value.androidPackage === 'string' ? value.androidPackage : '',
      androidSigner: typeof value.androidSigner === 'string' ? value.androidSigner : '',
      username: typeof value.username === 'string' ? value.username : '',
      password: typeof value.password === 'string' ? value.password : '',
      websites: Array.isArray(value.websites) ? value.websites.filter(link => typeof link === 'string').slice(0, 6) : [],
      url: typeof value.url === 'string' ? value.url : '',
      totp: typeof value.totp === 'string' ? value.totp : '',
      notes: typeof value.notes === 'string' ? value.notes : '',
      categories: Array.isArray(value.categories) ? value.categories.filter(x => typeof x === 'string') : [],
    };
  } finally {
    bytes.fill(0);
  }
}

function close() {
  if (vault) {
    vault.lock();
    vault.free();
    vault = undefined;
  }
}

const operations = {
  create: (password) => {
    close();
    vault = VaultSession.create(password);
    return JSON.parse(vault.headerJson());
  },
  unlock: (password, header) => {
    close();
    vault = VaultSession.unlock(password, JSON.stringify(header));
  },
  changeMasterPassword: (current, next, header) =>
    JSON.parse(VaultSession.changeMasterPassword(current, next, JSON.stringify(header))),
  verifyPassword: (password, header) => {
    const verification = VaultSession.unlock(password, JSON.stringify(header));
    verification.lock();
    verification.free();
  },
  prepareRecoveryReset: (password, header) =>
    JSON.parse(VaultSession.prepareRecoveryReset(password, JSON.stringify(header))),
  recoverHeader: (code, password, header, recovery) =>
    JSON.parse(VaultSession.recoverHeader(code, password, JSON.stringify(header), JSON.stringify(recovery))),
  wrapPasskey: (secret, password, header) =>
    JSON.parse(VaultSession.wrapForPasskey(secret, password, JSON.stringify(header))),
  unlockPasskey: (secret, header, envelope) => {
    close();
    vault = VaultSession.unlockWithPasskey(secret, JSON.stringify(header), JSON.stringify(envelope));
  },
  reseed: rows => rows.flatMap(({ id, envelope, conflict }) => {
    const account = read(id, envelope);
    const remote = conflict && read(id, conflict.envelope);
    const updated = account ? [{ id, envelope: seal(id, 1, account) }] : [];
    if (remote && remote.type !== 'avatar') {
      const copy = newRecordId();
      updated.push({ id: copy, envelope: seal(copy, 1, remote) });
    }
    return updated;
  }),
  nativeSiteKey: (id, envelope) => {
    const key = read(id, envelope)?.siteKey;
    if (!key) return null;
    if (key.scalar) return key;
    const bytes = vault.openRecord(key.keyId, JSON.stringify(key.sealedKey));
    try {
      if (bytes?.length !== 96) throw new Error('Invalid passkey');
      const scalar = btoa(String.fromCharCode(...bytes.slice(64))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return { rp: key.rp, id: key.id, handle: key.handle, scalar };
    } finally { bytes?.fill(0); }
  },
  createSitePasskey: (id, rp, user) => {
    const { credentialId, attestationObject, sealedKey } = JSON.parse(vault.createSitePasskey(id, rp));
    const siteKey = { rp, id: credentialId, handle: user.id, keyId: id, sealedKey, createdAt: Date.now() };
    const account = { type: 'password', title: user.displayName || user.name, username: user.name,
      url: 'https://' + rp, modifiedAt: Date.now(), siteKey };
    return { id: credentialId, attestationObject, envelope: seal(id, 1, account) };
  },
  signSitePasskey: (id, envelope, rp, hash, allowed) => {
    const account = read(id, envelope);
    const key = account?.siteKey;
    if (account?.trashed || key?.rp !== rp || (allowed.length && !allowed.includes(key.id))) {
      throw new Error('Passkey unavailable');
    }
    return { id: key.id, userHandle: key.handle,
      ...JSON.parse(vault.signSitePasskey(key.keyId, JSON.stringify(key.sealedKey), rp, key.id, hash)) };
  },
  open: read,
  detail: (id, envelope) => {
    const account = read(id, envelope);
    if (!account) return null;
    const { password, cardNumber, cardCode, cardPin, documentNumber, totp, passwordHistory, ...detail } = account;
    return {
      ...detail,
      passwordHistory: (passwordHistory ?? []).map(({ changedAt }) => ({ changedAt })),
      password: Boolean(password), cardNumber: Boolean(cardNumber),
      cardLastFour: cardNumber.replace(/\D/g, '').slice(-4),
      cardCode: Boolean(cardCode), cardPin: Boolean(cardPin), documentNumber: Boolean(documentNumber),
      totp: Boolean(totp),
    };
  },
  historyPassword: (id, envelope, index) => {
    const item = read(id, envelope);
    if (!item || !Number.isInteger(index) || index < 0) return '';
    const entry = item.passwordHistory?.[index];
    return typeof entry?.password === 'string' ? entry.password : '';
  },
  field: (id, envelope, field, index) => {
    const item = read(id, envelope);
    if (field === 'totp' || !item || !Object.hasOwn(item, field)) return '';
    const value = field === 'websites' ? item.websites[index] : item[field];
    return typeof value === 'string' ? value : '';
  },
  totpPeriod: (id, envelope) => parseTotp(read(id, envelope).totp).period * 1000,
  totp: async (id, envelope, now) => {
    const item = read(id, envelope);
    return item?.totp ? verificationCode(item.totp, now) : '';
  },
  sealName: (vaultId, revision, name) => seal(vaultId, revision, { vaultName: name }),
  openName: (vaultId, envelope) => {
    const bytes = vault.openRecord(vaultId, JSON.stringify(envelope));
    try {
      const name = JSON.parse(decoder.decode(bytes)).vaultName;
      if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error('Invalid vault name.');
      return name;
    } finally {
      bytes?.fill(0);
    }
  },
  summary: (id, envelope) => {
    const account = read(id, envelope);
    if (!account) return null;
    const { type, title, username, url, websites, categories, favorite, trashed, trashedAt, folderId, modifiedAt, notes } = account;
    return { hasSiteKey: Boolean(account.siteKey?.id && account.siteKey?.rp), androidApps: account.androidApps, androidPackage: account.androidPackage, androidSigner: account.androidSigner, type, title, username, url, websites, categories, favorite, trashed, trashedAt, folderId, modifiedAt, notes };
  },
  hibpPrefixes: async (rows) => {
    const prefixes = new Set();
    let checkedCount = 0;
    for (const row of rows) {
      const item = read(row.id, row.envelope);
      if (!item || item.trashed || item.type !== 'password' || !item.password) continue;
      checkedCount++;
      const bytes = encoder.encode(item.password);
      try {
        const hex = await sha1Hex(bytes);
        prefixes.add(hex.slice(0, 5));
      } finally {
        bytes.fill(0);
      }
    }
    return { prefixes: [...prefixes], checkedCount };
  },
  hibpMatch: async (rows, prefixResponses) => {
    const compromised = [];
    for (const row of rows) {
      const item = read(row.id, row.envelope);
      if (!item || item.trashed || item.type !== 'password' || !item.password) continue;
      const bytes = encoder.encode(item.password);
      try {
        const hex = await sha1Hex(bytes);
        const { prefix, suffix } = splitSha1Hash(hex);
        const rangeText = prefixResponses?.[prefix] ?? '';
        const count = parseRangeResponse(rangeText, suffix);
        if (count > 0) {
          compromised.push({ id: row.id, title: item.title, username: item.username, count });
        }
      } finally {
        bytes.fill(0);
      }
    }
    return compromised;
  },
  health: (rows, now) => {
    const uses = new Map();
    const accounts = [];
    for (const row of rows) {
      const item = read(row.id, row.envelope);
      if (!item || item.trashed || item.type !== 'password' || !item.password) continue;
      accounts.push({ ...item, id: row.id });
      uses.set(item.password, (uses.get(item.password) ?? 0) + 1);
    }
    const maxAge = 180 * 24 * 60 * 60 * 1000;
    return accounts.map(({ id, title, password, passwordChangedAt }) => ({
      id, title,
      weak: password.length < 12 || new Set(password).size < 5 ||
        /^(password|qwerty|letmein|admin|123456)/i.test(password),
      reused: uses.get(password) > 1,
      old: passwordChangedAt > 0 && now - passwordChangedAt > maxAge,
      unknownAge: !passwordChangedAt,
    })).filter(item => item.weak || item.reused || item.old || item.unknownAge);
  },
  seal,
  remove: (id, revision) => JSON.parse(vault.sealDeletion(id, revision)),
  id: newRecordId,
  generate: (length, upper, lower, digits, symbols) => {
    const bytes = generatePassword(length, upper, lower, digits, symbols);
    try {
      return decoder.decode(bytes);
    } finally {
      bytes.fill(0);
    }
  },
  backup: (records, conflicts) => {
    for (const item of conflicts) {
      const copyId = newRecordId();
      const account = read(item.id, item.envelope);
      if (account?.type === 'avatar') continue;
      const envelope = account ? seal(copyId, 1, account) : operations.remove(copyId, 1);
      records.push({ id: copyId, envelope });
    }
    return vault.exportBackup(JSON.stringify(records));
  },
  importItems: (password, json) => {
    const document = JSON.parse(json);
    const snapshot = document.backup ?? document;
    const source = VaultSession.importBackup(password, JSON.stringify(snapshot));
    try {
      const records = snapshot.records.flatMap(({ id, envelope }) => {
        const item = read(id, envelope, source);
        return item && item.type !== 'avatar' ? [{ id, item, destination: newRecordId() }] : [];
      });
      const folders = new Map(records.filter(row => row.item.type === 'folder')
        .map(row => [row.id, row.destination]));
      for (const { item } of records) {
        if (!item.siteKey?.sealedKey) continue;
        const key = item.siteKey;
        const bytes = source.openRecord(key.keyId, JSON.stringify(key.sealedKey));
        try { key.sealedKey = JSON.parse(vault.sealRecord(key.keyId, 1, bytes)); }
        finally { bytes?.fill(0); }
      }
      return records.map(({ item, destination }) => ({
        id: destination,
        envelope: seal(destination, 1, { ...item, folderId: folders.get(item.folderId) ?? '' }),
      }));
    } finally {
      source.lock();
      source.free();
    }
  },
  verifyBackup: (password, json, currentVaultId = '') => {
    const document = JSON.parse(json);
    const snapshot = document.backup ?? document;
    const candidate = VaultSession.importBackup(password, JSON.stringify(snapshot));
    try {
      const header = JSON.parse(candidate.headerJson());
      let recordCount = 0;
      let trashedCount = 0;
      for (const { id, envelope } of snapshot.records ?? []) {
        const item = read(id, envelope, candidate);
        if (!item || item.type === 'avatar') continue;
        if (item.trashed) trashedCount++;
        else recordCount++;
      }
      return {
        recordCount,
        trashedCount,
        sameVault: Boolean(currentVaultId && header.vaultId === currentVaultId),
        vaultId: header.vaultId,
      };
    } finally {
      candidate.lock();
      candidate.free();
    }
  },
  restore: (password, json) => {
    close();
    const document = JSON.parse(json);
    const snapshot = document.backup ?? document;
    vault = VaultSession.importBackup(password, JSON.stringify(snapshot));
    const records = snapshot.records.map(({ id, envelope }) => {
      const account = read(id, envelope);
      return { id, envelope: account ? seal(id, 1, account) : operations.remove(id, 1) };
    });
    return { header: JSON.parse(vault.headerJson()), records };
  },
  lock: close,
};

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    await ready;
    if (!Object.hasOwn(operations, op)) throw new Error('Unsupported crypto operation');
    self.postMessage({ id, value: await operations[op](...args) });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  } finally {
    for (const value of args) if (value instanceof Uint8Array) value.fill(0);
  }
};
