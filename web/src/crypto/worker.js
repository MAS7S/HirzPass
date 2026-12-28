import { parseTotp, verificationCode } from '../totp.js';
import {
  contactFields, documentFields, documentTypes,
  MAX_CUSTOM_FIELDS, MAX_CUSTOM_FIELD_LABEL, MAX_CUSTOM_FIELD_VALUE,
} from '../item-types.js';
import { normalizeReminderDate, normalizeReminderDays } from '../storage/document-reminders.js';
import { sanitizeAttachmentsMetadata } from './attachments.js';
import { nativeSiteKey, signSiteKey } from './site-passkey.js';
import { parseRangeResponse, sha1Hex, splitSha1Hash } from './hibp.js';
import { sanitizePasswordHistory, trimRecordToSizeLimit } from './password-history.js';
import { isWeakPassword } from './password-strength.js';
import { groupLetter } from '../storage/list-order.js';
import init, { RecordList, VaultSession, generatePassword, newRecordId } from '../../wasm/vault.js';

const ready = init();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
let vault;
let list, listed = []; // The text that a search looks through. It is wiped together with the open vault.

function seal(id, revision, account) {
  const { account: fitted } = trimRecordToSizeLimit(account);
  const bytes = encoder.encode(JSON.stringify(fitted));
  try {
    return JSON.parse(vault.sealRecord(id, revision, bytes));
  } finally {
    bytes.fill(0);
  }
}

const RECORD_TYPES = new Set([
  'password', 'note', 'card', 'folder', 'contact', 'document',
  'sharedItem', 'emailMask', 'emergencyContact', 'attachmentChunk',
]);

function sanitizeCustomFields(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const field of list) {
    if (!field || typeof field !== 'object') continue;
    const label = typeof field.label === 'string' ? field.label.trim().slice(0, MAX_CUSTOM_FIELD_LABEL) : '';
    const value = typeof field.value === 'string' ? field.value.slice(0, MAX_CUSTOM_FIELD_VALUE) : '';
    if (!label && !value) continue;
    out.push({ label: label || 'Field', value, secret: field.secret === true,
      ...(field.type === 'date' && !field.secret && { type: 'date' }) });
    if (out.length >= MAX_CUSTOM_FIELDS) break;
  }
  return out;
}

function sanitizeSharedWith(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || typeof entry.shareId !== 'string' || !entry.shareId) continue;
    out.push({
      shareId: entry.shareId.slice(0, 64),
      recipientEmail: typeof entry.recipientEmail === 'string' ? entry.recipientEmail.trim().slice(0, 254) : '',
      permission: entry.permission === 'edit' ? 'edit' : 'view',
      status: ['active', 'revoked', 'expired'].includes(entry.status) ? entry.status : 'active',
      expiresAt: Number.isSafeInteger(entry.expiresAt) && entry.expiresAt > 0 ? entry.expiresAt : 0,
      createdAt: Number.isSafeInteger(entry.createdAt) && entry.createdAt > 0 ? entry.createdAt : 0,
    });
    if (out.length >= 25) break;
  }
  return out;
}

const read = (id, envelope, source = vault) => decode(source.openRecord(id, JSON.stringify(envelope)));

/** The record in opened bytes, which are cleared. A deletion has none. */
function decode(bytes) {
  if (!bytes) return null;
  try {
    const value = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value.title !== 'string' || !value.title.trim()) {
      throw new Error('Unsupported account format.');
    }
    if (value.type === 'avatar') {
      return { type: 'avatar', title: 'Vault photo', photo: /^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(value.photo) ? value.photo : '' };
    }
    if (value.type === 'attachmentChunk') {
      return {
        type: 'attachmentChunk',
        title: 'Attachment chunk',
        parentId: typeof value.parentId === 'string' ? value.parentId : '',
        attachmentId: typeof value.attachmentId === 'string' ? value.attachmentId : '',
        index: Number.isSafeInteger(value.index) && value.index >= 0 ? value.index : 0,
        data: typeof value.data === 'string' ? value.data : '',
      };
    }
    const type = RECORD_TYPES.has(value.type) ? value.type : 'password';
    return {
      type,
      ...Object.fromEntries(Object.keys({ ...contactFields, ...documentFields }).map(key => [key, typeof value[key] === 'string' ? value[key] : ''])),
      documentKind: documentTypes.includes(value.documentKind) ? value.documentKind : 'other',
      reminderDaysBefore: normalizeReminderDays(value.reminderDaysBefore),
      ...(value.reminderDate && { reminderDate: normalizeReminderDate(value.reminderDate) }),
      favorite: value.favorite === true,
      trashed: value.trashed === true,
      trashedAt: Number.isSafeInteger(value.trashedAt) && value.trashedAt >= 0 ? value.trashedAt : 0,
      folderId: typeof value.folderId === 'string' ? value.folderId : '',
      modifiedAt: Number.isSafeInteger(value.modifiedAt) ? value.modifiedAt : 0,
      passwordChangedAt: Number.isSafeInteger(value.passwordChangedAt) ? value.passwordChangedAt : 0,
      lastUpdatedByEmail: typeof value.lastUpdatedByEmail === 'string' ? value.lastUpdatedByEmail.trim().slice(0, 254) : '',
      passwordHistory: sanitizePasswordHistory(value.passwordHistory),
      customFields: sanitizeCustomFields(value.customFields),
      attachments: sanitizeAttachmentsMetadata(value.attachments),
      sharedWith: sanitizeSharedWith(value.sharedWith),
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
      ...(type === 'sharedItem' ? {
        direction: value.direction === 'incoming' ? 'incoming' : 'outgoing',
        sourceRecordId: typeof value.sourceRecordId === 'string' ? value.sourceRecordId : '',
        sourceType: typeof value.sourceType === 'string' ? value.sourceType : 'password',
        shareId: typeof value.shareId === 'string' ? value.shareId : '',
        senderEmail: typeof value.senderEmail === 'string' ? value.senderEmail : '',
        recipientEmail: typeof value.recipientEmail === 'string' ? value.recipientEmail : '',
        permission: value.permission === 'edit' ? 'edit' : 'view',
        status: ['active', 'revoked', 'expired'].includes(value.status) ? value.status : 'active',
        expiresAt: Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0 ? value.expiresAt : 0,
        createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : 0,
        payload: value.payload && typeof value.payload === 'object' ? value.payload : {},
      } : {}),
      ...(type === 'emailMask' ? {
        alias: typeof value.alias === 'string' ? value.alias : '',
        forwardTo: typeof value.forwardTo === 'string' ? value.forwardTo : '',
        website: typeof value.website === 'string' ? value.website : '',
        active: value.active !== false,
      } : {}),
      ...(type === 'emergencyContact' ? {
        contactEmail: typeof value.contactEmail === 'string' ? value.contactEmail : '',
        permission: value.permission === 'takeover' ? 'takeover' : 'view',
        waitDays: Number.isSafeInteger(value.waitDays) ? value.waitDays : 7,
        status: ['configured', 'kit_issued', 'pending_grant', 'granted', 'revoked'].includes(value.status) ? value.status : 'configured',
        grantRequestedAt: Number.isSafeInteger(value.grantRequestedAt) ? value.grantRequestedAt : 0,
        grantAfterAt: Number.isSafeInteger(value.grantAfterAt) ? value.grantAfterAt : 0,
      } : {}),
    };
  } finally {
    bytes.fill(0);
  }
}

function close() {
  list?.free();
  list = undefined;
  listed = [];
  if (vault) {
    vault.lock();
    vault.free();
    vault = undefined;
  }
}

/** What a list may show of a record. */
function summarize(account) {
  if (!account) return null;
  if (account.type === 'attachmentChunk') {
    return { type: 'attachmentChunk', title: account.title, parentId: account.parentId, attachmentId: account.attachmentId, index: account.index };
  }
  const {
    type, title, username, url, websites, categories, favorite, trashed, trashedAt, folderId, modifiedAt, notes,
    documentKind, documentIssueDate, documentExpiry, reminderDaysBefore, reminderDate,
    attachments, sharedWith,
  } = account;
  return {
    hasSiteKey: Boolean(account.siteKey?.id && account.siteKey?.rp),
    passkeyOnly: Boolean(account.siteKey?.id && account.siteKey?.rp) && !account.password,
    androidApps: account.androidApps, androidPackage: account.androidPackage, androidSigner: account.androidSigner,
    type, title, username, url, websites, categories, favorite, trashed, trashedAt, folderId, modifiedAt, notes,
    ...(type === 'contact' ? { email: account.email } : {}),
    documentKind, documentIssueDate, documentExpiry, reminderDaysBefore, reminderDate,
    attachmentCount: attachments?.length ?? 0,
    sharedCount: sharedWith?.filter(s => s.status === 'active').length ?? 0,
    ...(type === 'sharedItem' ? {
      direction: account.direction,
      sourceRecordId: account.sourceRecordId,
      sourceType: account.sourceType,
      shareId: account.shareId,
      senderEmail: account.senderEmail,
      recipientEmail: account.recipientEmail,
      permission: account.permission,
      status: account.status,
      expiresAt: account.expiresAt,
    } : {}),
    ...(type === 'emailMask' ? {
      alias: account.alias,
      forwardTo: account.forwardTo,
      website: account.website,
      active: account.active,
    } : {}),
    ...(type === 'emergencyContact' ? {
      contactEmail: account.contactEmail,
      permission: account.permission,
      waitDays: account.waitDays,
      status: account.status,
      grantRequestedAt: account.grantRequestedAt,
      grantAfterAt: account.grantAfterAt,
    } : {}),
  };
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
  /** Whether the key of the device opens this vault. The open vault stays as it is. */
  verifyPasskey: (secret, header, envelope) => {
    const verification = VaultSession.unlockWithPasskey(secret, JSON.stringify(header), JSON.stringify(envelope));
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
  nativeSiteKey: (id, envelope) => nativeSiteKey(vault, read(id, envelope)?.siteKey),
  createSitePasskey: (id, rp, user, alg) => {
    const { credentialId, sealedKey, ...registration } = JSON.parse(vault.createSitePasskey(id, rp, alg));
    const siteKey = { rp, id: credentialId, handle: user.id, keyId: id, sealedKey, createdAt: Date.now() };
    const account = { type: 'password', title: user.displayName || user.name || rp, username: user.name,
      url: 'https://' + rp, modifiedAt: Date.now(), siteKey };
    return { id: credentialId, ...registration, envelope: seal(id, 1, account) };
  },
  signSitePasskey: (id, envelope, rp, hash, allowed) => {
    const account = read(id, envelope);
    if (account?.trashed) throw new Error('Passkey unavailable');
    return signSiteKey(vault, id, account?.siteKey, rp, hash, allowed);
  },
  open: read,
  detail: (id, envelope) => {
    const account = read(id, envelope);
    if (!account) return null;
    const { password, cardNumber, cardCode, cardPin, documentNumber, totp, passwordHistory, customFields, payload, siteKey, ...detail } = account;
    let safePayload;
    if (account.type === 'sharedItem' && payload && typeof payload === 'object') {
      const pCardNum = typeof payload.cardNumber === 'string' ? payload.cardNumber : '';
      safePayload = {
        ...payload,
        password: Boolean(payload.password),
        cardNumber: Boolean(pCardNum),
        cardLastFour: pCardNum.replace(/\D/g, '').slice(-4),
        cardCode: Boolean(payload.cardCode),
        cardPin: Boolean(payload.cardPin),
        documentNumber: Boolean(payload.documentNumber),
        totp: Boolean(payload.totp),
        customFields: Array.isArray(payload.customFields)
          ? payload.customFields.map(({ label, value, secret }) => ({
            label,
            secret: Boolean(secret),
            hasValue: Boolean(value),
            value: secret ? '' : value,
          }))
          : [],
      };
    }
    return {
      ...detail,
      ...(siteKey && { siteKey: { rp: siteKey.rp, id: siteKey.id, createdAt: siteKey.createdAt } }),
      ...(safePayload ? { payload: safePayload } : {}),
      passwordHistory: (passwordHistory ?? []).map(({ changedAt, updatedByEmail }) => ({
        changedAt,
        updatedByEmail: updatedByEmail || '',
      })),
      customFields: (customFields ?? []).map(({ label, value, secret }) => ({
        label,
        secret: Boolean(secret),
        hasValue: Boolean(value),
        value: secret ? '' : value,
      })),
      password: Boolean(password), cardNumber: Boolean(cardNumber),
      cardLastFour: cardNumber.replace(/\D/g, '').slice(-4),
      cardCode: Boolean(cardCode), cardPin: Boolean(cardPin), documentNumber: Boolean(documentNumber),
      totp: Boolean(totp),
    };
  },
  sharedField: (id, envelope, field, customIndex) => {
    const item = read(id, envelope);
    if (!item || item.type !== 'sharedItem' || !item.payload) return '';
    if (field === 'customFields') {
      if (!Number.isInteger(customIndex) || customIndex < 0) return '';
      const entry = item.payload.customFields?.[customIndex];
      return typeof entry?.value === 'string' ? entry.value : '';
    }
    if (!Object.hasOwn(item.payload, field)) return '';
    const value = item.payload[field];
    return typeof value === 'string' ? value : '';
  },
  customFieldValue: (id, envelope, index) => {
    const item = read(id, envelope);
    if (!item || !Number.isInteger(index) || index < 0) return '';
    const field = item.customFields?.[index];
    return typeof field?.value === 'string' ? field.value : '';
  },
  historyPassword: (id, envelope, index) => {
    const item = read(id, envelope);
    if (!item || !Number.isInteger(index) || index < 0) return '';
    const entry = item.passwordHistory?.[index];
    return typeof entry?.password === 'string' ? entry.password : '';
  },
  openAttachmentChunk: (id, envelope) => {
    const chunk = read(id, envelope);
    if (!chunk || chunk.type !== 'attachmentChunk') return null;
    return { parentId: chunk.parentId, attachmentId: chunk.attachmentId, index: chunk.index, data: chunk.data };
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
  summary: (id, envelope) => summarize(read(id, envelope)),
  // The whole list in one call: what each row shows, and its place by title. Also what a search looks through.
  list: (rows, avatarId, language) => {
    let photo = '';
    const items = vault.openRecords(JSON.stringify(rows)).map((bytes, at) => {
      try {
        if (bytes === undefined) return { unreadable: true };
        const account = decode(bytes);
        if (rows[at].id !== avatarId) return { info: summarize(account) };
        photo = account?.photo || '';
        return { avatar: true };
      } catch {
        return { unreadable: true };
      }
    });
    const folders = new Map(items.flatMap(({ info }, at) => info?.type === 'folder' && !info.trashed ? [[rows[at].id, info.title]] : []));
    const text = encoder.encode(JSON.stringify(items.map(({ info }) => ({
      letter: groupLetter(info?.title, language),
      title: info?.title || '',
      text: [info?.title, ...(info?.categories ?? []), folders.get(info?.folderId), info?.notes].join(' '),
      identifiers: [info?.username, info?.email, info?.url, ...(info?.websites ?? []), info?.senderEmail, info?.recipientEmail].join(' '),
    }))));
    list ??= new RecordList();
    listed = rows.map(row => row.id);
    list.replace(text, language === 'ar').forEach((place, at) => { items[at].place = place; });
    return { items, photo };
  },
  search: (terms, hideIdentifiers) => Array.from(list?.search(terms, hideIdentifiers) ?? [], at => listed[at]),
  // What Android needs to fill these logins, in one call.
  autofill: rows => Promise.all(rows.map(async ({ id, envelope }) => {
    const { title, username, password, totp, siteKey, url, websites, androidApps, androidPackage, androidSigner } = read(id, envelope);
    return { id, title, username, password, totp, siteKey, url, websites, androidApps, androidPackage, androidSigner,
      nativeKey: siteKey ? await nativeSiteKey(vault, siteKey) : null };
  })),
  exportRecordsForEmergency: (rows) => {
    const exported = [];
    for (const row of rows) {
      const item = read(row.id, row.envelope);
      if (!item || item.trashed) continue;
      if (!['password', 'note', 'card', 'contact', 'document'].includes(item.type)) continue;
      exported.push({ id: row.id, ...item });
    }
    return exported;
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
  // With `only`, the other rows just show whether that one password is reused.
  health: (rows, now, only) => {
    const uses = new Map();
    const accounts = [];
    for (const row of rows) {
      const item = read(row.id, row.envelope);
      if (!item || item.trashed || item.type !== 'password' || !item.password) continue;
      accounts.push({ ...item, id: row.id });
      uses.set(item.password, (uses.get(item.password) ?? 0) + 1);
    }
    const maxAge = 180 * 24 * 60 * 60 * 1000;
    const checked = only ? accounts.filter(({ id }) => id === only) : accounts;
    return checked.map(({ id, title, username, url, password, passwordChangedAt }) => ({
      id, title,
      weak: isWeakPassword(password, [title, username, url]),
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
      const idMap = new Map(records.map(row => [row.id, row.destination]));
      const folders = new Map(records.filter(row => row.item.type === 'folder')
        .map(row => [row.id, row.destination]));
      for (const { item } of records) {
        if (!item.siteKey?.sealedKey) continue;
        const key = item.siteKey;
        const bytes = source.openRecord(key.keyId, JSON.stringify(key.sealedKey));
        try { key.sealedKey = JSON.parse(vault.sealRecord(key.keyId, 1, bytes)); }
        finally { bytes?.fill(0); }
      }
      return records.map(({ item, destination }) => {
        const mapped = { ...item, folderId: folders.get(item.folderId) ?? '' };
        if (mapped.type === 'attachmentChunk') {
          mapped.parentId = idMap.get(mapped.parentId) ?? mapped.parentId;
        } else if (Array.isArray(mapped.attachments) && mapped.attachments.length) {
          mapped.attachments = mapped.attachments.map(att => ({
            ...att,
            chunkIds: att.chunkIds.map(cid => idMap.get(cid) ?? cid),
          }));
        }
        return {
          id: destination,
          envelope: seal(destination, 1, mapped),
        };
      });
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
        if (!item || item.type === 'avatar' || item.type === 'attachmentChunk') continue;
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
