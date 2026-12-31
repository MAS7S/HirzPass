import { getDomain } from 'tldts';
import { signSiteKey, siteAlgorithm, siteClient, siteResponse } from '../../../web/src/crypto/site-passkey.js';
import { sameHeader } from '../../../web/src/storage/vault-store.js';
import { isRelatedOrigin } from './related-origins.js';
import { generateNewRecordId, openSiteAccount, sealPasswordRecord } from '../core/crypto.js';

const fail = (name = 'NotAllowedError') => { throw new DOMException('', name); };
const native = { fallback: true };
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** `related` means that this website is not one of the RP, so only the RP itself can allow it. */
export function relyingParty(sender, requested) {
  if (sender?.frameId !== 0 || !Number.isInteger(sender.tab?.id)) fail('SecurityError');
  let url;
  try {
    url = new URL(sender.url || sender.tab.url);
    if (sender.tab.url && new URL(sender.tab.url).origin !== url.origin) fail('SecurityError');
  } catch { fail('SecurityError'); }
  const { origin, hostname, protocol } = url;
  if ((sender.origin && sender.origin !== origin) ||
      !(protocol === 'https:' || (protocol === 'http:' && hostname === 'localhost')) ||
      !domain.test(hostname) || /^[\d.]+$/.test(hostname)) fail('SecurityError');
  const input = requested === undefined ? hostname : requested;
  if (typeof input !== 'string' || !input || /[^\p{L}\p{N}\p{M}.-]/u.test(input)) fail('SecurityError');
  let rp;
  try { rp = new URL('https://' + input).hostname; } catch { fail('SecurityError'); }
  if (rp.length > 253 || !domain.test(rp) ||
      (hostname !== rp && !getDomain(rp, { allowPrivateDomains: true }))) fail('SecurityError');
  return { rp, origin, related: hostname !== rp && !hostname.endsWith('.' + rp) };
}

function validBytes(value, max) {
  if (typeof value !== 'string' || !/^[\w-]+$/.test(value) || value.length > Math.ceil(max * 4 / 3)) return false;
  try {
    const bytes = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return bytes.length <= max && btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') === value;
  } catch { return false; }
}

function clientData(create, challenge, origin) {
  const json = JSON.stringify({ type: create ? 'webauthn.create' : 'webauthn.get', challenge, origin, crossOrigin: false });
  return btoa(json).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// One operation per top-level runtime port. The page never supplies a hash,
// verification result, vault row ID, or a prompt decision.
export async function beginPasskey(request, sender, services) {
  const { preferences, storage, sessions, available, verify, serialize, sync, lock, active } = services;
  const prefs = await preferences();
  if (prefs.passkeysEnabled === false) return native;
  const { method, options } = request;
  const create = method === 'create';
  if ((!create && method !== 'get') || !options) fail();
  const { rp, origin, related } = relyingParty(sender, create ? options.rp?.id : options.rpId);
  const { user, challenge } = options;
  const ids = (create ? options.excludeCredentials : options.allowCredentials) ?? [];
  if (!validBytes(challenge, 65536) || !Array.isArray(ids) || ids.length > 256 ||
      ids.some(id => !validBytes(id, 1023))) return native;
  let algorithm;
  if (create) {
    if (!validBytes(user?.id, 64) || [user.name, user.displayName, options.rp?.name].some(
      text => typeof text !== 'string' || text.length > 1024)) return native;
    try { algorithm = siteAlgorithm(options); } catch { return native; }
  }
  // This comes before any look at the vault, so a website that is not listed cannot find out what is in it or whether it is open.
  // The browser makes its own check then, and other passkeys of this computer still work.
  if (related && !await isRelatedOrigin(rp, origin, services.signal)) return native;
  const cache = await storage.loadVaultCache();
  if (!cache?.header) return native;
  const { header } = cache;
  const client = clientData(create, challenge, origin);
  let verifiedSession;
  let selected;
  let matches = [];

  function find(current) {
    const session = sessions.getSession();
    if (!sameHeader(header, current?.header) || !sameHeader(header, sessions.getUnlockedHeader())) fail();
    const list = [];
    if (create && !ids.length) return list;
    for (const row of current.records) {
      const item = openSiteAccount(session, row.id, row.envelope);
      if (!item || item.siteKey.rp !== rp || (ids.length && !ids.includes(item.siteKey.id))) continue;
      if (create) fail('InvalidStateError');
      if (!create) list.push({ id: item.siteKey.id, name: item.username || item.title, title: item.title, row });
    }
    return list;
  }

  const locked = !sessions.isUnlocked();
  if (!locked && !create) {
    matches = find(cache);
    if (!matches.length) return native;
  }
  const hello = cache.biometric?.provider === 'native' && await available();
  const view = {
    language: prefs.language, theme: prefs.theme, rp, origin, create, hello, locked,
    ...(create && { site: options.rp.name, username: user.name, displayName: user.displayName }),
    accounts: matches.map(({ id, name, title }) => ({ id, name, title })),
  };

  async function check() {
    if (!active() || (await preferences()).passkeysEnabled === false || !active()) fail();
  }

  async function complete() {
    const current = await storage.loadVaultCache();
    await check();
    if (verifiedSession !== sessions.getSession()) fail();
    const list = find(current);
    if (create) {
      const id = await generateNewRecordId();
      await check();
      const result = JSON.parse(verifiedSession.createSitePasskey(id, rp, algorithm));
      const { credentialId, sealedKey, authenticatorData, attestationObject, publicKey, publicKeyAlgorithm } = result;
      const createdAt = Date.now();
      const siteKey = { rp, id: credentialId, handle: user.id, keyId: id, sealedKey, createdAt };
      const account = { type: 'password', title: user.displayName.trim() || user.name.trim() || rp,
        username: user.name, url: 'https://' + rp, modifiedAt: createdAt, siteKey };
      const envelope = sealPasswordRecord(verifiedSession, id, 1, account);
      await storage.saveVaultCache({ ...current, records: [...current.records, { id, envelope }],
        outbox: [...(current.outbox ?? []), { id, revision: 1, envelope, parent: null }] });
      // The vault was opened only for this passkey.
      if (locked) await lock();
      sync();
      return { credential: siteResponse(true, options, credentialId, { clientDataJSON: client,
        authenticatorData, attestationObject, publicKey, publicKeyAlgorithm, transports: ['internal'] }) };
    }
    if (!list.length) return native;
    if (!selected) {
      if (list.length > 1) {
        matches = list;
        return { prompt: { ...view, locked: false, accounts: list.map(({ id, name, title }) => ({ id, name, title })) } };
      }
      selected = list[0].id;
    }
    const row = list.find(entry => entry.id === selected)?.row;
    if (!row) fail();
    const { hash } = await siteClient({ client });
    await check();
    const account = openSiteAccount(verifiedSession, row.id, row.envelope);
    // Synced WASM keys sign a constant zero counter. No record mutation is needed.
    const { id, authenticatorData, signature, userHandle } =
      await signSiteKey(verifiedSession, row.id, account.siteKey, rp, hash, ids);
    await check();
    if (verifiedSession !== sessions.getSession()) fail();
    return { credential: siteResponse(false, options, id, { clientDataJSON: client, authenticatorData, signature, userHandle }) };
  }

  return {
    prompt: view,
    create,
    async decide({ action, id, password }) {
      const unlockOnly = action === 'unlock';
      if (unlockOnly && (!locked || verifiedSession)) fail();
      await check();
      if (!create && matches.length && !selected) {
        if (!matches.some(entry => entry.id === id)) fail();
        selected = id;
      }
      if (!verifiedSession) {
        const current = await storage.loadVaultCache();
        if (!sameHeader(header, current?.header)) fail();
        if ((!hello && !password) || !await verify(current, password, active, services.signal)) {
          return { passwordRequired: true, wrongPassword: Boolean(password) };
        }
        verifiedSession = sessions.getSession();
      } else if (create && verifiedSession !== sessions.getSession()) {
        verifiedSession = undefined; // Locked since. The next try asks again.
        fail();
      }
      await sessions.touchActivity();
      await check();
      // Unlocking a vault never authorizes a registration.
      if (unlockOnly && create) return { prompt: { ...view, locked: false, hello: false } };
      return serialize(complete);
    },
  };
}
