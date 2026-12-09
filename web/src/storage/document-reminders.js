export const ALLOWED_REMINDER_DAYS = [0, 7, 30, 60, 90];
const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeReminderDays(value) {
  const num = Number(value);
  return ALLOWED_REMINDER_DAYS.includes(num) ? num : 30;
}

/**
 * Parses YYYY-MM-DD, YYYY-MM, MM/YY, or MM/YYYY into a UTC midnight timestamp.
 */
export function parseDocumentExpiryDate(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    return ms;
  }

  match = /^(\d{4})-(\d{1,2})$/.exec(text);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) return null;
    return Date.UTC(year, month, 0);
  }

  match = /^(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  if (match) {
    const month = Number(match[1]);
    const year = match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]);
    if (month < 1 || month > 12) return null;
    return Date.UTC(year, month, 0);
  }

  return null;
}

export function getDocumentReminderState(doc, now = Date.now()) {
  const reminderDaysBefore = normalizeReminderDays(doc?.reminderDaysBefore);
  const expiryTimestamp = parseDocumentExpiryDate(doc?.documentExpiry);
  if (expiryTimestamp === null) {
    return { expiryTimestamp: null, daysRemaining: null, status: 'none', reminderDaysBefore };
  }
  const nowDate = new Date(now);
  const todayUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const daysRemaining = Math.ceil((expiryTimestamp - todayUtc) / DAY_MS);
  if (daysRemaining < 0) {
    return { expiryTimestamp, daysRemaining, status: 'expired', reminderDaysBefore };
  }
  if (reminderDaysBefore > 0 && daysRemaining <= reminderDaysBefore) {
    return { expiryTimestamp, daysRemaining, status: 'due_soon', reminderDaysBefore };
  }
  return { expiryTimestamp, daysRemaining, status: 'upcoming', reminderDaysBefore };
}

export function findDueDocumentReminders(items, now = Date.now()) {
  if (!Array.isArray(items)) return [];
  return items
    .filter(item => item && item.type === 'document' && !item.trashed)
    .map(item => ({ item, reminder: getDocumentReminderState(item, now) }))
    .filter(({ reminder }) => reminder.status === 'expired' || reminder.status === 'due_soon')
    .sort((a, b) => a.reminder.expiryTimestamp - b.reminder.expiryTimestamp);
}
