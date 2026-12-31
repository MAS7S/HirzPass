import { VaultUiError } from '../../../web/src/errors.js';
import { openVaultStore } from '../../../web/src/storage/vault-store.js';
import { sendBackgroundMessage } from '../popup/rpc.js';
import { useNativeRegistration, usesSharedVault } from './crypto-session.js';

// Same exports as web/src/crypto/passkey.js. With the Windows app installed, Windows Hello keeps the secret and the
// background worker asks for it. Without it, the browser's own passkey does, as in the web app.
const random = size => crypto.getRandomValues(new Uint8Array(size));
const toText = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const toBytes = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));

export const supportsPasskeys = () => true;
export const isVaultPasskeyUsable = registration => Boolean(registration?.provider);

async function ask(signal, registration, prf) {
  const credential = await navigator.credentials.get({
    signal,
    publicKey: {
      challenge: random(32),
      rpId: location.hostname,
      allowCredentials: [{ type: 'public-key', id: toBytes(registration.credentialId), transports: ['internal'] }],
      userVerification: 'required',
      timeout: 60_000,
      ...(prf && { extensions: { prf: { eval: { first: toBytes(registration.salt) } } } }),
    },
  });
  if (!credential || toText(new Uint8Array(credential.rawId)) !== registration.credentialId
    || !(new Uint8Array(credential.response.authenticatorData)[32] & 0x04)) throw new VaultUiError('passkey.failed');
  return credential;
}

function secretOf(credential) {
  const bytes = credential.getClientExtensionResults().prf?.results?.first;
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== 32) throw new VaultUiError('passkey.unsupported');
  return new Uint8Array(bytes);
}

export async function createVaultPasskey(_profileId, signal) {
  const { available } = await sendBackgroundMessage('hirz:probeNativeBiometric');
  if (signal.aborted) throw new VaultUiError('passkey.failed');
  if (available) {
    const registration = { credentialId: toText(random(24)), salt: toText(random(32)), provider: 'native' };
    useNativeRegistration(registration);
    return { registration, secret: new Uint8Array(0) };
  }
  const salt = random(32);
  const credential = await navigator.credentials.create({
    signal,
    publicKey: {
      challenge: random(32),
      rp: { name: 'HirzPass', id: location.hostname },
      user: { id: random(32), name: 'HirzPass vault', displayName: 'HirzPass vault unlock' },
      pubKeyCredParams: [-7, -8, -257].map(alg => ({ type: 'public-key', alg })),
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
      timeout: 60_000,
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  if (!credential?.getClientExtensionResults().prf?.enabled) throw new VaultUiError('passkey.unsupported');
  const registration = { credentialId: toText(new Uint8Array(credential.rawId)), salt: toText(salt), provider: 'webauthn' };
  const secret = credential.getClientExtensionResults().prf.results?.first
    ? secretOf(credential) : await readVaultPasskey(registration, signal);
  return { registration, secret };
}

/** The background worker opens the vault itself, so a late answer to the prompt must find it locked again. */
function closePrompt() {
  if (usesSharedVault()) return; // Opened with the master password, which ends the prompt too.
  void sendBackgroundMessage('hirz:vaultStatus')
    .then(status => status.unlocked ? undefined : sendBackgroundMessage('hirz:lockVault')).catch(() => {});
}

export async function readVaultPasskey(registration, signal, profileId) {
  if (registration.provider === 'native') {
    if (profileId) await sendBackgroundMessage('hirz:useVault', { profileId });
    if (signal.aborted) throw new VaultUiError('passkey.failed');
    signal.addEventListener('abort', closePrompt, { once: true });
    const result = await sendBackgroundMessage('hirz:unlockBiometricInline')
      .finally(() => signal.removeEventListener('abort', closePrompt));
    if (!result.ok) {
      if (result.errorKey === 'passkey.canceled') throw Object.assign(new Error('Canceled'), { name: 'NotAllowedError' });
      throw new VaultUiError(result.errorKey ?? 'passkey.failed');
    }
    return new Uint8Array(0);
  }
  return secretOf(await ask(signal, registration, true));
}

export async function removeVaultPasskey(registration, profileId) {
  if (registration?.provider === 'native') {
    const item = (await (await openVaultStore()).profiles()).find(value => value.id === profileId);
    if (item) await sendBackgroundMessage('hirz:removeNativeBiometric', { vaultId: item.header.vaultId });
  } else if (registration?.credentialId) {
    await window.PublicKeyCredential?.signalUnknownCredential?.({ rpId: location.hostname,
      credentialId: registration.credentialId }).catch(() => {});
  }
}

export async function verifyVaultDevice(registration, signal) {
  if (!registration?.provider) throw new VaultUiError('totp.setup');
  if (registration.provider === 'native') {
    const result = await sendBackgroundMessage('hirz:verifyNativeBiometric');
    if (!result.ok) throw new VaultUiError(result.errorKey ?? 'passkey.failed');
  } else await ask(signal, registration, false);
  if (signal.aborted) throw new VaultUiError('passkey.failed');
}
