export const TRASH_RETENTION_DAYS = 30;
export const TRASH_DAY_MS = 24 * 60 * 60 * 1000;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * TRASH_DAY_MS;

export function isTrashExpired(info, now = Date.now()) {
  if (!info?.trashed) return false;
  const trashedAt = Number.isSafeInteger(info.trashedAt) && info.trashedAt > 0 ? info.trashedAt : 0;
  if (!trashedAt) return false;
  return now - trashedAt >= TRASH_RETENTION_MS;
}

export function trashDaysRemaining(info, now = Date.now()) {
  if (!info?.trashed) return TRASH_RETENTION_DAYS;
  const trashedAt = Number.isSafeInteger(info.trashedAt) && info.trashedAt > 0 ? info.trashedAt : now;
  const remainingMs = TRASH_RETENTION_MS - Math.max(0, now - trashedAt);
  return Math.max(0, Math.ceil(remainingMs / TRASH_DAY_MS));
}

export function findExpiredTrashRows(rows, now = Date.now()) {
  return rows.filter(row => row?.info?.trashed === true && !row.conflict && isTrashExpired(row.info, now));
}

export function findLegacyTrashRows(rows) {
  return rows.filter(row => row?.info?.trashed === true && !row.conflict && !(Number.isSafeInteger(row.info.trashedAt) && row.info.trashedAt > 0));
}
