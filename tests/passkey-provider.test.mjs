import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { generateRegistrationOptions, generateAuthenticationOptions,
  verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import init, { newRecordId, VaultSession } from '../web/wasm/vault.js';
import { nativeSiteKey, signSiteKey, siteAlgorithm, siteClient, siteResponse } from '../web/src/crypto/site-passkey.js';

await init({ module_or_path: await readFile(new URL('../web/wasm/vault_bg.wasm', import.meta.url)) });
const rp = 'example.org';
const decode = value => Buffer.from(value, 'base64url');
const encode = value => Buffer.from(value).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const options = (...algs) => ({ pubKeyCredParams: algs.map(alg => ({ type: 'public-key', alg })) });

test('provider negotiates in RP order and reports only requested client extensions', () => {
  assert.equal(siteAlgorithm(options()), -7);
  assert.throws(() => siteAlgorithm(options(-37, -35)));
  assert.throws(() => siteAlgorithm({ ...options(-7), authenticatorSelection: { authenticatorAttachment: 'cross-platform' } }));
  for (const alg of [-7, -8, -257]) {
    const request = options(-37, alg, -7);
    request.pubKeyCredParams.unshift({ type: 'other', alg: -7 }, null);
    request.extensions = { credProps: true, unknown: true };
    for (const attestation of ['none', 'indirect', 'direct', 'enterprise']) {
      for (const residentKey of ['preferred', 'discouraged', 'required']) {
        for (const userVerification of ['preferred', 'discouraged', 'required']) {
          request.attestation = attestation;
          request.authenticatorSelection = { residentKey, userVerification, authenticatorAttachment: 'platform' };
          assert.equal(siteAlgorithm(request), alg);
          const response = siteResponse(true, request, 'a', {});
          assert.equal(response.authenticatorAttachment, 'platform');
          assert.deepEqual(response.clientExtensionResults, { credProps: { rk: true } });
        }
      }
    }
    assert.deepEqual(siteResponse(false, request, 'a', {}).clientExtensionResults, {});
    assert.deepEqual(siteResponse(true, options(alg), 'a', {}).clientExtensionResults, {});
  }
});

test('delegated hash takes precedence without misrepresenting the original browser JSON', async () => {
  const client = encode('{"type":"webauthn.get","origin":"https://example.org","challenge":"YQ"}');
  const hash = digest(decode(client));
  for (const supplied of [undefined, encode(hash)]) {
    const result = await siteClient({ client, hash: supplied });
    assert.equal(result.clientDataJSON, client);
    assert.deepEqual(Buffer.from(result.hash), hash);
  }
  const opaque = digest('browser-specific clientDataJSON');
  const delegated = await siteClient({ client, hash: encode(opaque) });
  assert.equal(delegated.clientDataJSON, '');
  assert.deepEqual(Buffer.from(delegated.hash), opaque);
  const native = encode(JSON.stringify({ type: 'webauthn.get', origin: 'android:apk-key-hash:' + encode(hash), challenge: 'YQ' }));
  const app = await siteClient({ client: native, hash: encode(opaque) });
  assert.deepEqual(Buffer.from(app.hash), digest(decode(native)));
  assert.equal(app.clientDataJSON, native);
  assert.equal((await siteClient({ hash: encode(opaque) })).clientDataJSON, '');
  await assert.rejects(siteClient({ hash: 'YQ' }));
  await assert.rejects(siteClient({}));
});

test('an independent RP accepts registrations and assertions for browser and APK origins', async () => {
  const vault = VaultSession.create(new TextEncoder().encode('temporary RP verification vault'));
  const web = 'https://login.example.org';
  const apk = 'android:apk-key-hash:' + encode(digest('fixture signing certificate'));
  try {
    for (const alg of [-7, -8, -257]) for (const origin of [web, apk]) {
      const checks = { expectedOrigin: origin, expectedRPID: rp, requireUserVerification: true };
      const client = (type, challenge) => encode(JSON.stringify({ type, challenge, origin,
        crossOrigin: false, ...(origin === web && { browserField: true }) }));
      const request = await generateRegistrationOptions({ rpID: rp, rpName: 'Example', userName: 'fixture',
        supportedAlgorithmIDs: [-37, alg], extensions: { credProps: true },
        authenticatorSelection: { userVerification: 'required', residentKey: 'required' } });
      const keyId = newRecordId();
      const registration = JSON.parse(vault.createSitePasskey(keyId, rp, siteAlgorithm(request)));
      const { credentialId: id, sealedKey, ...attestation } = registration;
      const args = { ...checks, expectedChallenge: request.challenge, supportedAlgorithmIDs: [alg],
        response: siteResponse(true, request, id, { ...attestation, transports: ['internal'],
          clientDataJSON: client('webauthn.create', request.challenge) }) };
      const accepted = await verifyRegistrationResponse(args);
      assert.ok(accepted.verified);
      const { credential, fmt, credentialDeviceType, credentialBackedUp } = accepted.registrationInfo;
      assert.equal(fmt, 'none');
      assert.equal(credentialDeviceType, 'multiDevice');
      assert.equal(credentialBackedUp, false);
      await assert.rejects(verifyRegistrationResponse({ ...args, expectedRPID: 'other.org' }));
      await assert.rejects(verifyRegistrationResponse({ ...args, expectedOrigin: 'https://other.org' }));

      const key = { rp, keyId, id, sealedKey, handle: request.user.id };
      for (const snapshot of [key, await nativeSiteKey(vault, key)]) {
        const auth = await generateAuthenticationOptions({ rpID: rp, userVerification: 'required' });
        // Only the browser knows the exact signed bytes when it supplies a digest.
        const clientDataJSON = client('webauthn.get', auth.challenge);
        const { hash } = await siteClient(origin === web
          ? { hash: encode(digest(decode(clientDataJSON))) } : { client: clientDataJSON });
        const { id: assertionId, ...signed } = await signSiteKey(vault, keyId, snapshot, rp, hash, []);
        const assertion = { ...checks, expectedChallenge: auth.challenge, credential,
          response: siteResponse(false, auth, assertionId, { ...signed, clientDataJSON }) };
        assert.ok((await verifyAuthenticationResponse(assertion)).verified);
        await assert.rejects(verifyAuthenticationResponse({ ...assertion, expectedChallenge: 'changed' }));
      }
    }
  } finally { vault.free(); }
});

// Check the complete canonical CBOR against an independently decoded SPKI.
function expectedCose(alg, key) {
  const { x, y, n, e } = key.export({ format: 'jwk' });
  const hex = text => Buffer.from(text, 'hex');
  if (alg === -7) return Buffer.concat([hex('a5010203262001215820'), decode(x), hex('225820'), decode(y)]);
  if (alg === -8) return Buffer.concat([hex('a4010103272006215820'), decode(x)]);
  assert.equal(decode(n).length, 256);
  assert.equal(e, 'AQAB');
  return Buffer.concat([hex('a401030339010020590100'), decode(n), hex('2143010001')]);
}

test('real WASM registration, native snapshot, import, assertions and legacy keys', async () => {
  const vault = VaultSession.create(new TextEncoder().encode('long fixture-only master password'));
  const hash = digest('browser-owned challenge, origin and topOrigin');
  try {
    assert.throws(() => vault.createSitePasskey(newRecordId(), rp, -37));
    for (const alg of [-7, -8, -257]) {
      const keyId = newRecordId();
      const r = JSON.parse(vault.createSitePasskey(keyId, rp, alg));
      const id = r.credentialId;
      const key = { rp, id, keyId, sealedKey: r.sealedKey, handle: 'YQ' };
      assert.equal(r.publicKeyAlgorithm, alg);
      const publicKey = createPublicKey({ key: decode(r.publicKey), format: 'der', type: 'spki' });
      const data = decode(r.authenticatorData);
      assert.deepEqual(data.subarray(0, 32), digest(rp));
      assert.equal(data[32], 0x4d);
      assert.equal(data.readUInt32BE(33), 0);
      assert.equal(data.subarray(37, 53).toString('hex'), '8f92fe5bd7754f7b856ce3c4187bb608');
      assert.equal(data.readUInt16BE(53), 32);
      assert.equal(encode(data.subarray(55, 87)), id);
      assert.deepEqual(data.subarray(87), expectedCose(alg, publicKey));
      const head = Buffer.from('a363666d74646e6f6e656761747453746d74a0686175746844617461', 'hex');
      const length = data.length > 255 ? [0x59, data.length >> 8, data.length & 255] : [0x58, data.length];
      assert.deepEqual(decode(r.attestationObject), Buffer.concat([head, Buffer.from(length), data]));

      const native = await nativeSiteKey(vault, key);
      assert.equal(native.alg, alg);
      assert.ok(native[({ '-7': 'scalar', '-8': 'seed', '-257': 'pkcs8' })[alg]]);
      const verifyAssertion = async (credential, flags) => {
        const a = await signSiteKey(vault, keyId, credential, rp, hash, [id]);
        const auth = decode(a.authenticatorData);
        assert.deepEqual(auth, Buffer.concat([digest(rp), Buffer.from([flags, 0, 0, 0, 0])]));
        const valid = clientHash => verify(alg === -8 ? null : 'sha256', Buffer.concat([auth, clientHash]), publicKey, decode(a.signature));
        assert.ok(valid(hash));
        assert.ok(!valid(digest(hash)));
        assert.equal(a.userHandle, 'YQ');
      };
      await verifyAssertion(key, 0x0d);
      await verifyAssertion(native, 0x0d);
      if (alg === -7) {
        delete native.alg;
        await verifyAssertion(native, 5);
        const old = Buffer.concat([digest(rp), decode(id), decode(native.scalar)]);
        const legacy = { ...key, sealedKey: JSON.parse(vault.sealRecord(keyId, 1, old)) };
        assert.deepEqual(await nativeSiteKey(vault, legacy), native);
        await verifyAssertion(legacy, 5);
      }
      await assert.rejects(nativeSiteKey(vault, { ...key, rp: 'wrong.org' }));
      await assert.rejects(signSiteKey(vault, keyId, key, rp, hash, ['other']));
      await assert.rejects(signSiteKey(vault, keyId, key, rp, hash.subarray(1), []));
      await assert.rejects(signSiteKey(vault, keyId, { ...key, id: 'other' }, rp, hash, []));
    }
  } finally { vault.free(); }
});
