// Called by PasskeyInteropTest. Exchange only ephemeral fixture keys over pipes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { readFile } from 'node:fs/promises';
import { json } from 'node:stream/consumers';
import init, { newRecordId, VaultSession } from '../web/wasm/vault.js';
import { nativeSiteKey, signSiteKey, siteResponse } from '../web/src/crypto/site-passkey.js';

const decode = value => Buffer.from(value, 'base64url');
const sha256 = value => createHash('sha256').update(value).digest();
const { fixtures, clientDataJSON } = await json(process.stdin);
const clientHash = sha256(decode(clientDataJSON));
await init({ module_or_path: await readFile(new URL('../web/wasm/vault_bg.wasm', import.meta.url)) });
const vault = VaultSession.create(new TextEncoder().encode('temporary cross-platform test vault'));
try {
  const output = [];
  for (const { key, registration: response } of fixtures) {
    const { alg, id, rp, handle } = key;
    const checks = { expectedOrigin: 'android:apk-key-hash:' + Buffer.alloc(32, 1).toString('base64url'),
      expectedRPID: 'example.org', requireUserVerification: true };
    const registered = await verifyRegistrationResponse({ ...checks, response, expectedChallenge: 'Y3JlYXRl',
      supportedAlgorithmIDs: [alg] });
    assert.ok(registered.verified);
    const { id: assertionId, ...assertion } = await signSiteKey(vault, newRecordId(), key, rp, clientHash, [id]);
    const data = decode(assertion.authenticatorData);
    assert.equal(assertion.userHandle, handle);
    assert.deepEqual(data, Buffer.concat([sha256(rp), Buffer.from([0x0d, 0, 0, 0, 0])]));
    const verified = await verifyAuthenticationResponse({ ...checks, expectedChallenge: 'YWJj',
      credential: registered.registrationInfo.credential,
      response: siteResponse(false, {}, assertionId, { ...assertion, clientDataJSON }) });
    assert.ok(verified.verified);

    const keyId = newRecordId();
    const registration = JSON.parse(vault.createSitePasskey(keyId, rp, alg));
    const exported = await nativeSiteKey(vault, {
      keyId, sealedKey: registration.sealedKey, id: registration.credentialId, rp, handle,
    });
    output.push({ key: exported, publicKey: registration.publicKey });
  }
  process.stdout.write(JSON.stringify(output));
} finally {
  vault.free();
}
