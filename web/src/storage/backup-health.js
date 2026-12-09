export const BACKUP_REMINDER_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export const BACKUP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const BACKUP_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export function getLastBackupAt(profile) {
  const manual = Number.isSafeInteger(profile?.lastBackupAt) && profile.lastBackupAt > 0 ? profile.lastBackupAt : 0;
  const auto = Number.isSafeInteger(profile?.deviceBackup?.savedAt) && profile.deviceBackup.savedAt > 0
    ? profile.deviceBackup.savedAt
    : 0;
  return Math.max(manual, auto);
}

/**
 * Evaluates backup health for the current vault profile.
 * Returns { status: 'empty' | 'ok' | 'warning' | 'never', lastBackupAt, daysSinceBackup, showBanner }.
 */
export function getBackupHealthState(profile, activeItemCount, now = Date.now()) {
  const lastBackupAt = getLastBackupAt(profile);
  const dismissedAt = Number.isSafeInteger(profile?.backupReminderDismissedAt) ? profile.backupReminderDismissedAt : 0;
  const snoozed = dismissedAt > 0 && now - dismissedAt < BACKUP_SNOOZE_MS;

  if (activeItemCount <= 0) {
    return { status: 'empty', lastBackupAt, daysSinceBackup: 0, showBanner: false };
  }

  if (lastBackupAt > 0) {
    const elapsed = Math.max(0, now - lastBackupAt);
    const daysSinceBackup = Math.floor(elapsed / (24 * 60 * 60 * 1000));
    const overdue = elapsed >= BACKUP_REMINDER_INTERVAL_MS;
    return {
      status: overdue ? 'warning' : 'ok',
      lastBackupAt,
      daysSinceBackup,
      showBanner: overdue && !snoozed,
    };
  }

  const created = Number.isSafeInteger(profile?.created) && profile.created > 0 ? profile.created : 0;
  const overdueNever = created ? (now - created >= BACKUP_GRACE_MS) : true;
  return {
    status: 'never',
    lastBackupAt: 0,
    daysSinceBackup: null,
    showBanner: overdueNever && !snoozed,
  };
}
