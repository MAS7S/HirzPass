import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  appendPasswordHistory,
  MAX_RECORD_PLAINTEXT_BYTES,
  sanitizePasswordHistory,
} from '../web/src/crypto/password-history.js';
import {
  createSharePackage,
  openSharePackage,
  parseSharePackage,
  SHARE_PREFIX,
} from '../web/src/crypto/sharing.js';
import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_ATTACHMENT_BYTES,
  reassembleAttachmentChunks,
  sanitizeAttachmentName,
  sanitizeAttachmentsMetadata,
  sha256Hex,
  splitAttachmentIntoChunks,
} from '../web/src/crypto/attachments.js';
import { usesUndeliveredEmail } from '../web/src/tools/undelivered-email.js';
import { parseImportFile } from '../web/src/import/importers.js';
import { contactCountryOptions, generateContactIdentity } from '../web/src/tools/contact-identity.js';
import {
  computeEmergencyGrantState,
  createEmergencyKit,
  initiateEmergencyGrantRequest,
  openEmergencyKit,
} from '../web/src/tools/emergency-access.js';
import {
  findDueDocumentReminders,
  getDocumentReminderState,
  parseDocumentExpiryDate,
} from '../web/src/storage/document-reminders.js';

test('contact identities use fictional details and country selection preserves legacy values', () => {
  const first = generateContactIdentity(Uint8Array.from([0, 0, 0, 0, 0, 1, 45, 15]));
  const second = generateContactIdentity(Uint8Array.from([2, 5, 0, 0, 0, 2, 53, 16]));
  assert.equal(first.fullName, 'Amber Brook');
  assert.match(first.phone, /^\+1 202-555-01\d{2}$/);
  assert.match(first.email, /@example\.invalid$/);
  assert.notEqual(first.email, second.email);
  assert.notEqual(first.fullName, second.fullName);
  assert.ok(Object.values(first).every(Boolean));

  const options = new Map(contactCountryOptions('ar', 'Legacy stored country'));
  assert.equal(options.get('Jordan'), new Intl.DisplayNames('ar', { type: 'region' }).of('JO'));
  assert.ok(options.has(first.country));
  assert.equal(options.get('Legacy stored country'), 'Legacy stored country');
});

test('password history records updatedByEmail when provided and preserves backwards compatibility', () => {
  const withEmail = appendPasswordHistory('old-pass', [], 'new-pass', 123456, 'alice@example.com');
  assert.deepEqual(withEmail, [
    { password: 'old-pass', changedAt: 123456, updatedByEmail: 'alice@example.com' },
  ]);

  const sanitized = sanitizePasswordHistory([
    { password: 'p1', changedAt: 100, updatedByEmail: '  bob@example.com  ' },
    { password: 'p2', changedAt: 200 },
  ]);
  assert.deepEqual(sanitized, [
    { password: 'p1', changedAt: 100, updatedByEmail: 'bob@example.com' },
    { password: 'p2', changedAt: 200 },
  ]);
});

test('zero-knowledge share packages encrypt, verify AAD/expiry, and decrypt with key or passcode', async () => {
  const payload = {
    type: 'password',
    title: 'GitHub',
    username: 'octocat',
    password: 'super-secret-password',
    url: 'https://github.com',
  };

  // Key-based share
  const keyShare = await createSharePackage(payload, {
    shareId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
    senderEmail: 'alice@example.com',
    recipientEmail: 'bob@example.com',
    permission: 'view',
    expiresAt: 2_000_000_000_000,
    createdAt: 1_750_000_000_000,
  });
  assert.ok(keyShare.packageText.startsWith(SHARE_PREFIX));
  assert.ok(keyShare.shareKey.length > 20);
  assert.ok(!keyShare.packageText.includes('super-secret-password'));
  assert.equal('senderEmail' in keyShare.bundleObject, false);
  assert.equal('recipientEmail' in keyShare.bundleObject, false);
  const decodedEnvelope = parseSharePackage(keyShare.packageText);
  assert.equal('senderEmail' in decodedEnvelope, false);
  assert.equal('recipientEmail' in decodedEnvelope, false);

  const opened = await openSharePackage(keyShare.packageText, keyShare.shareKey, 1_750_000_100_000);
  assert.equal(opened.shareId, 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4');
  assert.equal(opened.senderEmail, 'alice@example.com');
  assert.equal(opened.recipientEmail, 'bob@example.com');
  assert.equal(opened.permission, 'view');
  assert.equal(opened.payload.password, 'super-secret-password');

  // Expired share must fail before decryption
  await assert.rejects(
    () => openSharePackage(keyShare.packageText, keyShare.shareKey, 2_000_000_000_001),
    /expired/i,
  );

  // Tampered permission breaks AES-GCM AAD verification
  const tampered = parseSharePackage(keyShare.packageText);
  tampered.permission = 'edit';
  await assert.rejects(() => openSharePackage(tampered, keyShare.shareKey, 1_750_000_100_000));

  // Passcode-based share
  const passShare = await createSharePackage(
    { type: 'card', title: 'Corp Card', cardholder: 'Alice', cardNumber: '4111111111111111', cardCode: '999' },
    { senderEmail: 'alice@example.com', recipientEmail: 'bob@example.com', permission: 'edit', passcode: 'correct-horse-battery' },
  );
  assert.equal('senderEmail' in passShare.bundleObject, false);
  assert.equal('recipientEmail' in passShare.bundleObject, false);
  const openedPass = await openSharePackage(passShare.packageText, 'correct-horse-battery');
  assert.equal(openedPass.senderEmail, 'alice@example.com');
  assert.equal(openedPass.recipientEmail, 'bob@example.com');
  assert.equal(openedPass.permission, 'edit');
  assert.equal(openedPass.payload.cardNumber, '4111111111111111');
  await assert.rejects(() => openSharePackage(passShare.packageText, 'wrong-passcode'));

  // Legacy share packages with outer envelope emails and shorter passcodes remain readable
  const legacyBundle = {
    ...passShare.bundleObject,
    senderEmail: 'legacy-sender@example.com',
    recipientEmail: 'legacy-recipient@example.com',
  };
  const legacyPackageText = SHARE_PREFIX + Buffer.from(JSON.stringify(legacyBundle)).toString('base64url');
  const openedLegacy = await openSharePackage(legacyPackageText, 'correct-horse-battery');
  assert.equal(openedLegacy.senderEmail, 'alice@example.com');
  assert.equal(openedLegacy.recipientEmail, 'bob@example.com');
  const openedLegacyObj = await openSharePackage(legacyBundle, 'correct-horse-battery');
  assert.equal(openedLegacyObj.senderEmail, 'alice@example.com');

  // Short passcode (< 12 chars) is rejected
  await assert.rejects(() => createSharePackage(payload, { passcode: '1234' }), /12 characters/i);
  await assert.rejects(() => createSharePackage(payload, { passcode: '12345678901' }), /12 characters/i);
});

test('encrypted attachments split under plaintext budget, sanitize names, and verify SHA-256', async () => {
  assert.equal(sanitizeAttachmentName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeAttachmentName('...hidden<script>.pdf'), 'hiddenscript.pdf');

  const raw = new Uint8Array(ATTACHMENT_CHUNK_BYTES * 2 + 123);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 31 + (i >> 8)) & 0xff;

  let counter = 0;
  const { sha256, size, chunks } = await splitAttachmentIntoChunks(raw, {
    parentId: 'parent1234',
    attachmentId: 'att1234',
    idGenerator: () => `chunk-${++counter}`,
  });

  assert.equal(size, raw.byteLength);
  assert.equal(chunks.length, 3);
  for (const chunk of chunks) {
    const serializedBytes = new TextEncoder().encode(JSON.stringify(chunk.record)).byteLength;
    assert.ok(serializedBytes < MAX_RECORD_PLAINTEXT_BYTES);
  }

  const reassembled = await reassembleAttachmentChunks(chunks.map(c => c.record), sha256, size);
  assert.deepEqual(reassembled, raw);

  // Corrupted chunk SHA-256 mismatch and missing SHA-256 are rejected
  const broken = chunks.map(c => ({ ...c.record }));
  broken[1].data = broken[0].data;
  await assert.rejects(() => reassembleAttachmentChunks(broken, sha256, size), /integrity|size mismatch/i);
  await assert.rejects(() => reassembleAttachmentChunks(chunks.map(c => c.record), '', size), /SHA-256/i);

  // Oversized file is rejected
  await assert.rejects(
    () => splitAttachmentIntoChunks(new Uint8Array(MAX_ATTACHMENT_BYTES + 1), {
      parentId: 'p', attachmentId: 'a', idGenerator: () => 'c',
    }),
    /limit/i,
  );

  // Metadata sanitization filters invalid entries
  const meta = sanitizeAttachmentsMetadata([
    { id: 'att1', name: '../id.pdf', mimeType: 'application/pdf', size: 100, sha256: await sha256Hex(raw), chunkIds: ['c1'], createdAt: 10 },
    { id: '', name: 'bad', size: 10, chunkIds: ['c2'] },
  ]);
  assert.equal(meta.length, 1);
  assert.equal(meta[0].name, 'id.pdf');
});

test('no hirzmask.app address can be created', async () => {
  // The only shipped mention is the check that warns about addresses saved by older versions.
  const allowed = 'web/src/tools/undelivered-email.js';
  const root = new URL('../', import.meta.url);
  const mentions = [];
  for (const folder of ['web', 'extension', 'android/app/src/main', 'crates', 'src-tauri', 'desktop', 'scripts']) {
    const entries = await readdir(new URL(folder + '/', root), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:js|mjs|json|html|css|kt|java|rs|xml|nsh|nsi|ps1|py|sh|toml|webmanifest)$/.test(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      const name = relative(fileURLToPath(root), path).replaceAll('\\', '/');
      if (/hirzmask|generateMaskedEmail|relay\\?\.hirzpass\\?\.local/i.test(await readFile(path, 'utf8'))) mentions.push(name);
    }
  }
  assert.deepEqual(mentions, [allowed]);

  for (let first = 0; first < 256; first++) {
    const identity = generateContactIdentity(Uint8Array.from([first, 255 - first, first, 0, 7, first, first, 1]));
    assert.match(identity.email, /^[a-z]+\.[a-z]+\.[0-9a-f]{8}@example\.invalid$/);
    assert.equal(usesUndeliveredEmail(identity), false);
  }
});

test('saved hirzmask.app addresses are recognized without changing the item', () => {
  const alias = 'shop.abcdef12@hirzmask.app';
  for (const item of [
    { username: alias }, { email: alias.toUpperCase() }, { type: 'emailMask', alias },
    { notes: `Signed up with ${alias}.` }, { customFields: [{ label: 'Mail', value: alias }] },
    { type: 'sharedItem', payload: { username: alias } }, { username: 'a.b@relay.hirzpass.local' },
  ]) {
    const before = structuredClone(item);
    assert.equal(usesUndeliveredEmail(item), true, JSON.stringify(item));
    assert.deepEqual(item, before);
  }
  for (const username of ['', 'me@example.com', 'me@hirzmask.app.example.com', 'me@nothirzmask.app', 'me@hirzmask.apple']) {
    assert.equal(usesUndeliveredEmail({ username }), false, username);
  }
  assert.equal(usesUndeliveredEmail(null), false);

  const imported = parseImportFile(`name,url,username,password\nShop,https://shop.example,${alias},secret-value\n`, { fileName: 'passwords.csv' });
  assert.ok(JSON.stringify(imported).includes(alias));
});

test('emergency access enforces delay-grant timer and encrypts/decrypts emergency kits', async () => {
  const baseNow = 1_750_000_000_000;
  const contact = { contactEmail: 'trusted@example.com', permission: 'view', waitDays: 7, status: 'configured' };
  const requested = initiateEmergencyGrantRequest(contact, baseNow);

  const beforeWait = computeEmergencyGrantState(requested, baseNow + 6 * 24 * 60 * 60 * 1000);
  assert.equal(beforeWait.effectiveStatus, 'pending_grant');
  assert.equal(beforeWait.isGranted, false);
  assert.equal(beforeWait.remainingDays, 1);

  const afterWait = computeEmergencyGrantState(requested, baseNow + 7 * 24 * 60 * 60 * 1000);
  assert.equal(afterWait.effectiveStatus, 'granted');
  assert.equal(afterWait.isGranted, true);

  const revoked = computeEmergencyGrantState({ ...requested, status: 'revoked' }, baseNow + 30 * 24 * 60 * 60 * 1000);
  assert.equal(revoked.effectiveStatus, 'revoked');
  assert.equal(revoked.isGranted, false);

  const kitJson = await createEmergencyKit(
    [{ id: 'r1', type: 'password', title: 'Bank', password: 'bank-password' }],
    { contactEmail: 'trusted@example.com', permission: 'view', waitDays: 7, passphrase: 'emergency-passphrase-123', now: baseNow },
  );
  assert.ok(!kitJson.includes('bank-password'));

  const decrypted = await openEmergencyKit(kitJson, 'emergency-passphrase-123');
  assert.equal(decrypted.contactEmail, 'trusted@example.com');
  assert.equal(decrypted.records[0].password, 'bank-password');
  await assert.rejects(() => openEmergencyKit(kitJson, 'wrong-passphrase'));
});

test('document reminders parse dates, classify expiry windows, and sort due documents', () => {
  const now = Date.UTC(2026, 5, 1); // 2026-06-01
  assert.equal(parseDocumentExpiryDate('2026-06-15'), Date.UTC(2026, 5, 15));
  assert.equal(parseDocumentExpiryDate('2026-02-31'), null);
  assert.notEqual(parseDocumentExpiryDate('08/27'), null);

  const expired = { type: 'document', title: 'Old ID', documentExpiry: '2026-05-20', reminderDaysBefore: 30 };
  const dueSoon = { type: 'document', title: 'Passport', documentExpiry: '2026-06-20', reminderDaysBefore: 30 };
  const farFuture = { type: 'document', title: 'Lease', documentExpiry: '2027-01-01', reminderDaysBefore: 30 };
  const trashed = { type: 'document', title: 'Trashed', documentExpiry: '2026-05-01', reminderDaysBefore: 30, trashed: true };

  assert.equal(getDocumentReminderState(expired, now).status, 'expired');
  assert.equal(getDocumentReminderState(dueSoon, now).status, 'due_soon');
  assert.equal(getDocumentReminderState(farFuture, now).status, 'upcoming');

  const due = findDueDocumentReminders([farFuture, dueSoon, trashed, expired], now);
  assert.deepEqual(due.map(d => d.item.title), ['Old ID', 'Passport']);
});


test('a document date reminder can become due without an expiry date', () => {
  const now = new Date(2026, 5, 15, 12).getTime();
  const doc = { type: 'document', reminderDate: '2026-06-15', reminderDaysBefore: 0 };
  assert.equal(getDocumentReminderState(doc, now).status, 'reminder_due');
  assert.equal(getDocumentReminderState({ ...doc, reminderDate: '2026-06-16' }, now).status, 'none');
  assert.equal(getDocumentReminderState({ ...doc, reminderDate: '2026-02-30' }, now).status, 'none');
  assert.equal(findDueDocumentReminders([doc], now).length, 1);
});
