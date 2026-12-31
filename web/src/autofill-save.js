import { appendPasswordHistory } from './crypto/password-history.js';

export function linkedApps(account) {
  if (account?.androidApps?.length) return account.androidApps;
  return account?.androidPackage ? [{ pkg: account.androidPackage, signature: account.androidSigner }] : [];
}

/**
 * The record for a login or passkey that Android kept while the vault was locked. `mergedLogin` in LoginSave.kt makes the
 * same record while the app is closed; both follow tests/fixtures/autofill-saves.json.
 */
export function mergeAutofillChange(change, previous, now, email = '') {
  // Inside an app, the host is only the usual website of the app. The page is what the owner saw.
  const site = change.browser ? change.host : change.page;
  const data = { ...previous ?? change.account ?? { type: 'password', title: change.host || change.page || change.pkg,
    username: change.username, password: change.password, url: site ? 'https://' + site : '' } };
  if (change.recordId && previous && typeof change.password === 'string') {
    const same = previous.password === change.password;
    data.username = change.username || previous.username;
    data.passwordChangedAt = same ? previous.passwordChangedAt : now;
    data.lastUpdatedByEmail = same ? (previous.lastUpdatedByEmail || '') : email;
    data.passwordHistory = appendPasswordHistory(previous.password, previous.passwordHistory, change.password, previous.passwordChangedAt || previous.modifiedAt || now, email);
    data.password = change.password;
  }
  if (!change.browser && change.signature) {
    data.androidApps = [{ ...linkedApps(data).find(app => app.pkg === change.pkg && app.signature === change.signature), pkg: change.pkg, signature: change.signature },
      ...linkedApps(data).filter(app => app.pkg !== change.pkg)];
    data.androidPackage = change.pkg;
    data.androidSigner = change.signature;
  }
  data.modifiedAt = now;
  return data;
}
