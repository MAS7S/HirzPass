/**
 * Where a vault is in the cloud, as the path of its header. The first vault of an account is at `vault/header`, like every
 * vault saved before there could be more. A local vault with the note `further` is linked to its own document in `vaults`.
 */
export const firstPlace = uid => ['users', uid, 'vault', 'header'];
export const furtherPlace = (uid, vaultId) => ['users', uid, 'vaults', vaultId];
export const vaultPlace = (uid, item) => item?.further ? furtherPlace(uid, item.header.vaultId) : firstPlace(uid);

export const samePlace = (a, b) => a === b || Boolean(a && b) && a.join('/') === b.join('/');
