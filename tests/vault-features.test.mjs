import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { formatCardExpiry } from '../web/src/editor-card.js';
import { generateWords, recentGeneratorHistory } from '../web/src/tools/generator-history.js';
import {
  appendPasswordHistory,
  MAX_PASSWORD_HISTORY,
  MAX_RECORD_PLAINTEXT_BYTES,
  sanitizePasswordHistory,
  trimRecordToSizeLimit,
} from '../web/src/crypto/password-history.js';
import {
  findExpiredTrashRows,
  findLegacyTrashRows,
  isTrashExpired,
  TRASH_DAY_MS,
  TRASH_RETENTION_MS,
  trashDaysRemaining,
} from '../web/src/storage/trash.js';
import {
  BACKUP_GRACE_MS,
  BACKUP_REMINDER_INTERVAL_MS,
  BACKUP_SNOOZE_MS,
  getBackupHealthState,
  getLastBackupAt,
} from '../web/src/storage/backup-health.js';

test('card expiration inserts its slash and caps the year at two digits', () => {
  assert.equal(formatCardExpiry('11'), '11/');
  assert.equal(formatCardExpiry('11', { deleting: true }), '11');
  assert.equal(formatCardExpiry('11/2955'), '11/29');
  assert.equal(formatCardExpiry('112955'), '11/29');
});

test('generator history prunes expired entries and keeps the latest 200', () => {
  const now = 100 * 86_400_000;
  const entries = Array.from({ length: 202 }, (_, index) => ({
    id: String(index), createdAt: now - index, envelope: {},
  }));
  entries.push({ id: 'expired', createdAt: now - 91 * 86_400_000, envelope: {} });
  const recent = recentGeneratorHistory(entries.reverse(), now);
  assert.equal(recent.length, 200);
  assert.equal(recent[0].id, '0');
  assert.equal(recent[199].id, '199');
  assert.deepEqual(recentGeneratorHistory(entries.filter(entry => entry.id === 'expired'), now), []);
  const words = generateWords(4, '-', true, false);
  assert.match(words, /^[a-z]+(?:-[a-z]+){3}$/i);
  assert.match(words, /[A-Z]/);
  assert.match(generateWords(4, '_', false, true), /[0-9]/);
});

test('password history records previous passwords on change, caps at 15, and trims to fit 30 KiB', () => {
  let history = appendPasswordHistory('first-secret', [], 'second-secret', 1000);
  assert.deepEqual(history, [{ password: 'first-secret', changedAt: 1000 }]);

  // Unchanged password does not add duplicate history entry.
  const unchanged = appendPasswordHistory('second-secret', history, 'second-secret', 2000);
  assert.deepEqual(unchanged, history);

  // Exceeding MAX_PASSWORD_HISTORY retains only newest 15 entries.
  let current = 'second-secret';
  for (let i = 0; i < 20; i++) {
    const next = `secret-${i}`;
    history = appendPasswordHistory(current, history, next, 3000 + i);
    current = next;
  }
  assert.equal(history.length, MAX_PASSWORD_HISTORY);
  assert.equal(history[0].password, 'secret-18');

  // Sanitization strips malformed entries.
  assert.deepEqual(sanitizePasswordHistory([{ password: '', changedAt: 1 }, null, { password: 'ok', changedAt: 5 }]), [
    { password: 'ok', changedAt: 5 },
  ]);

  // Large record payload trims oldest passwordHistory entries to remain under MAX_RECORD_PLAINTEXT_BYTES.
  const oversized = {
    type: 'password',
    title: 'Big Account',
    notes: 'x'.repeat(29 * 1024),
    passwordHistory: Array.from({ length: 10 }, (_, idx) => ({
      password: 'p'.repeat(400) + idx,
      changedAt: 1000 + idx,
    })),
  };
  const { account: trimmed, byteLength } = trimRecordToSizeLimit(oversized);
  assert.ok(byteLength <= MAX_RECORD_PLAINTEXT_BYTES);
  assert.ok(trimmed.passwordHistory.length < 10);

  // Multi-byte Arabic notes exceeding 30 KiB UTF-8 budget are clamped safely without history.
  const multiByteOversized = {
    type: 'password',
    title: 'Arabic Note Account',
    notes: 'ملاحظة '.repeat(3500),
    passwordHistory: [],
  };
  const { account: clamped, byteLength: clampedBytes } = trimRecordToSizeLimit(multiByteOversized);
  assert.ok(clampedBytes <= MAX_RECORD_PLAINTEXT_BYTES);
  assert.ok(clamped.notes.length > 0 && clamped.notes.length < multiByteOversized.notes.length);
});

test('trash auto-purge expires items after exactly 30 days and protects legacy or conflicted rows', () => {
  const now = 1_750_000_000_000;
  const justUnder = { trashed: true, trashedAt: now - TRASH_RETENTION_MS + 1000 };
  const exact30 = { trashed: true, trashedAt: now - TRASH_RETENTION_MS };
  const legacy = { trashed: true, trashedAt: 0 };
  const active = { trashed: false, trashedAt: now - TRASH_RETENTION_MS };

  assert.equal(isTrashExpired(justUnder, now), false);
  assert.equal(trashDaysRemaining(justUnder, now), 1);
  assert.equal(isTrashExpired(exact30, now), true);
  assert.equal(trashDaysRemaining(exact30, now), 0);
  assert.equal(isTrashExpired(legacy, now), false);
  assert.equal(isTrashExpired(active, now), false);
  assert.equal(trashDaysRemaining({ trashed: true, trashedAt: now - 5 * TRASH_DAY_MS }, now), 25);

  const rows = [
    { id: 'expired', info: exact30 },
    { id: 'conflicted', info: exact30, conflict: { envelope: {} } },
    { id: 'fresh', info: justUnder },
    { id: 'legacy', info: legacy },
  ];
  assert.deepEqual(findExpiredTrashRows(rows, now).map(r => r.id), ['expired']);
  assert.deepEqual(findLegacyTrashRows(rows).map(r => r.id), ['legacy']);
});

test('backup health tracks manual/automatic backups, overdue reminders, and snooze window', () => {
  const now = 1_750_000_000_000;
  assert.equal(getLastBackupAt({ lastBackupAt: 500, deviceBackup: { savedAt: 900 } }), 900);
  assert.equal(getBackupHealthState({ created: now - BACKUP_REMINDER_INTERVAL_MS }, 0, now).showBanner, false);

  const recent = getBackupHealthState({ lastBackupAt: now - 5 * TRASH_DAY_MS }, 10, now);
  assert.equal(recent.status, 'ok');
  assert.equal(recent.showBanner, false);

  const overdue = getBackupHealthState({ lastBackupAt: now - BACKUP_REMINDER_INTERVAL_MS }, 10, now);
  assert.equal(overdue.status, 'warning');
  assert.equal(overdue.daysSinceBackup, 30);
  assert.equal(overdue.showBanner, true);

  const snoozed = getBackupHealthState({
    lastBackupAt: now - BACKUP_REMINDER_INTERVAL_MS,
    backupReminderDismissedAt: now - BACKUP_SNOOZE_MS + 1000,
  }, 10, now);
  assert.equal(snoozed.showBanner, false);

  const neverBackedUpOld = getBackupHealthState({ created: now - BACKUP_GRACE_MS }, 3, now);
  assert.equal(neverBackedUpOld.status, 'never');
  assert.equal(neverBackedUpOld.showBanner, true);
});

test('English and Arabic locale files define the exact same set of translation keys', async () => {
  const en = JSON.parse(await readFile(new URL('../web/src/locales/en.json', import.meta.url), 'utf8'));
  const ar = JSON.parse(await readFile(new URL('../web/src/locales/ar.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ar).sort());
});
