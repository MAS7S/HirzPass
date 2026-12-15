const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const fields = new Map([[-7, 'scalar'], [-8, 'seed'], [-257, 'pkcs8']]);

export function siteAlgorithm(options) {
  const params = options.pubKeyCredParams;
  if (!Array.isArray(params) || options.authenticatorSelection?.authenticatorAttachment === 'cross-platform') {
    throw new Error('Unsupported passkey request');
  }
  if (!params.length) return -7;
  const match = params.find(entry => entry?.type === 'public-key' && fields.has(entry.alg));
  if (!match) throw new Error('Unsupported passkey algorithm');
  return match.alg;
}

// The legacy Capacitor bridge supplies either the verified client's bytes or
// the browser's opaque digest. Never pair a signature with different bytes.
export async function siteClient({ client, hash }) {
  const supplied = hash == null ? null : decode(hash);
  if (supplied && supplied.length !== 32) throw new Error('Invalid client data hash');
  if (!client) {
    if (!supplied) throw new Error('Missing client data');
    return { hash: supplied, clientDataJSON: '' };
  }
  const json = decode(client);
  const { origin } = JSON.parse(new TextDecoder().decode(json));
  if (origin.startsWith('android:apk-key-hash:') || !supplied) {
    return { hash: await digest(json), clientDataJSON: client };
  }
  return { hash: supplied, clientDataJSON: encode(await digest(json)) === encode(supplied) ? client : '' };
}

export function siteResponse(create, options, id, response) {
  const clientExtensionResults = create && options.extensions?.credProps === true ? { credProps: { rk: true } } : {};
  return { id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', response, clientExtensionResults };
}

function keyField(alg, size) {
  const field = fields.get(alg);
  if (!field || (alg === -257 ? size < 256 || size > 4096 : size !== 32)) throw new Error('Invalid passkey');
  return field;
}

// Restricted to the encrypted Android vault snapshot. A legacy ES256 key
// has no algorithm tag and must retain BE=0 throughout its lifetime.
export async function nativeSiteKey(vault, key) {
  if (!key) return null;
  if (!key.sealedKey) {
    const field = fields.get(key.alg ?? -7);
    if (!field || !key[field]) throw new Error('Invalid native passkey');
    return key;
  }
  const rpHash = await digest(new TextEncoder().encode(key.rp));
  const bytes = vault.openRecord(key.keyId, JSON.stringify(key.sealedKey));
  try {
    if (!bytes || bytes.length < 96 || !rpHash.every((b, i) => b === bytes[i]) ||
        encode(bytes.subarray(32, 64)) !== key.id) throw new Error('Invalid passkey scope');
    const legacy = bytes.length === 96;
    const alg = legacy ? -7 : new DataView(bytes.buffer, bytes.byteOffset).getInt32(64);
    const secret = bytes.subarray(legacy ? 64 : 68);
    return { rp: key.rp, id: key.id, handle: key.handle, ...(!legacy && { alg }),
      [keyField(alg, secret.length)]: encode(secret) };
  } finally { bytes?.fill(0); }
}

export async function signSiteKey(vault, recordId, key, rp, hash, allowed) {
  if (!key || key.rp !== rp || (allowed.length && !allowed.includes(key.id))) throw new Error('Passkey unavailable');
  let { keyId, sealedKey } = key;
  if (!sealedKey) {
    // Native-created keys arrive inside the encrypted account. Adapt them to
    // the same scoped WASM record format without persisting a second copy.
    const id = decode(key.id);
    if (id.length !== 32) throw new Error('Invalid credential ID');
    const rpHash = await digest(new TextEncoder().encode(rp));
    const legacy = key.alg === undefined;
    const alg = legacy ? -7 : key.alg;
    const secret = decode(key[fields.get(alg)]);
    const buffer = new Uint8Array((legacy ? 64 : 68) + secret.length);
    try {
      keyField(alg, secret.length);
      buffer.set(rpHash);
      buffer.set(id, 32);
      if (!legacy) new DataView(buffer.buffer).setInt32(64, alg);
      buffer.set(secret, legacy ? 64 : 68);
      keyId = recordId;
      sealedKey = JSON.parse(vault.sealRecord(keyId, 1, buffer));
    } finally { secret.fill(0); buffer.fill(0); }
  }
  return { id: key.id, userHandle: key.handle,
    ...JSON.parse(vault.signSitePasskey(keyId, JSON.stringify(sealedKey), rp, key.id, hash)) };
}
