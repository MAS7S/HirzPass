// The settings that belong to one vault. They are saved in the entry of the vault, so they are deleted with it.
//
// A new vault starts with an empty list, which means the defaults below: every optional switch is off, and every
// built-in protection is on. Only the authenticator is on, or the form of a password hides its two-factor code. Before, these settings belonged to the account. A vault from that time takes them over
// once and gets the mark `earlier`. The theme, the language and the two-step sign-in still belong to the account.

import { currentScope, accountScope, nameIn, savedAccount } from './accounts.js';

export const DEFAULTS = Object.freeze({
  autolock: '5',
  lockOnHide: 'false',
  clipboardDelay: '15',
  screenshots: 'false',
  hideIdentifiers: 'false',
  siteIcons: 'false',
  authenticator: 'true',
  totpVerification: 'true',
  hiddenTips: '',
  'browserAutofill.chrome': 'false',
  'browserAutofill.brave': 'false',
});

// What a setting that was never changed meant while it belonged to the account.
const BEFORE = { ...DEFAULTS, lockOnHide: 'true', siteIcons: 'true' };

/** The value of one setting. Without an open vault it is the default. */
export const settingOf = (settings, name) => settings?.[name] ?? DEFAULTS[name];

/** What a vault without settings of its own used until now: those of its account. `uid` is empty without an owner. */
export function earlierSettings(uid) {
  const scope = savedAccount(uid) ? accountScope(uid) : currentScope();
  const settings = { earlier: true };
  for (const name of Object.keys(DEFAULTS)) {
    settings[name] = localStorage.getItem(nameIn(scope, name)) ?? BEFORE[name];
  }
  return settings;
}
