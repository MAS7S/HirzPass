import { Capacitor, registerPlugin } from '@capacitor/core';

const device = registerPlugin('HirzDevice');

/**
 * Android keeps the logins of one vault for autofill. This takes them away and fails when Android could not.
 * Logins that were saved while a vault was locked stay, because only that vault can take them over.
 */
export async function dropAutofillSnapshot() {
  if (Capacitor.getPlatform() === 'android') await device.autofillSuggestions({ clear: true });
}

/** Takes the logins away unless they belong to one of these vaults. */
export async function keepAutofillSnapshotOf(profiles) {
  if (Capacitor.getPlatform() === 'android') await device.keepAutofillSnapshot({ profiles });
}
