import { invoke, isTauri } from '@tauri-apps/api/core';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { BiometryType, NativeBiometric } from '@capgo/capacitor-native-biometric';
import { language } from '../i18n.js';
import { VaultUiError } from '../errors.js';

const device = registerPlugin('HirzDevice');
const decodeNativeSecret = secret => Uint8Array.from(atob(secret), ch => ch.charCodeAt(0));
const random = size => crypto.getRandomValues(new Uint8Array(size));
const relyingParty = () => location.hostname;
const isAndroid = () => Capacitor.getPlatform() === 'android';

const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const fromHex = hex => new Uint8Array(hex.match(/.{2}/g).map(h => parseInt(h, 16)));

export const supportsPasskeys = () => isTauri() || isAndroid() || Boolean(window.isSecureContext
  && window.PublicKeyCredential && navigator.credentials?.create && navigator.credentials?.get);

const windowsMethod = 'windows-consent';

export function isVaultPasskeyUsable(registration) {
  return Boolean(registration && (!isTauri() || registration.method === windowsMethod));
}

async function windowsConsent(command, parameters) {
  try {
    return await invoke(command, { ...parameters, arabic: language() === 'ar' });
  } catch (error) {
    if (typeof error === 'string' && error.startsWith('passkey.')) throw new VaultUiError(error);
    throw new VaultUiError('passkey.failed');
  }
}

function extractSecret(credential) {
  const bytes = credential?.getClientExtensionResults().prf?.results?.first;
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== 32) {
    throw new VaultUiError('passkey.unsupported');
  }
  return new Uint8Array(bytes);
}

export async function createVaultPasskey(vaultId, signal) {
  if (isTauri()) {
    const { credentialId, protected: protectedKey, secret } = await windowsConsent('hello_enroll', { profileId: vaultId });
    const bytes = Uint8Array.from(secret);
    secret.fill(0);
    return { registration: { credentialId, method: windowsMethod, protected: protectedKey }, secret: bytes };
  }
  if (isAndroid()) {
    const credentialId = toHex(random(16));
    const result = await device.vaultUnlock({ id: credentialId, enroll: true });
    if (signal.aborted) {
      await device.removeVaultUnlock({ id: credentialId });
      throw new VaultUiError('passkey.failed');
    }
    return { registration: { credentialId, native: true, method: 'android-keystore' }, secret: decodeNativeSecret(result.secret) };
  }

  const salt = random(32);
  const credential = await navigator.credentials.create({
    signal,
    publicKey: {
      challenge: random(32),
      rp: { name: 'HirzPass', id: relyingParty() },
      user: { id: random(32), name: 'HirzPass vault', displayName: 'HirzPass vault unlock' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
      timeout: 60_000,
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  const prf = credential?.getClientExtensionResults().prf;
  if (!prf?.enabled) throw new VaultUiError('passkey.unsupported');
  const registration = { credentialId: credential.rawId, salt };
  const secret = prf.results?.first ? extractSecret(credential) : await readVaultPasskey(registration, signal);
  return { registration, secret };
}

export async function readVaultPasskey(registration, signal, profileId) {
  if (isTauri()) {
    if (!isVaultPasskeyUsable(registration)) throw new VaultUiError('passkey.windowsRenew');
    const secret = await windowsConsent('hello_assert', { profileId, credentialId: registration.credentialId });
    const bytes = Uint8Array.from(secret);
    secret.fill(0);
    return bytes;
  }
  if (isAndroid() && registration?.native) {
    if (registration.method === 'android-keystore') {
      const result = await device.vaultUnlock({ id: registration.credentialId });
      if (signal.aborted) throw new VaultUiError('passkey.failed');
      return decodeNativeSecret(result.secret);
    }
    if (!registration.server) throw new VaultUiError('passkey.unsupported');
    const creds = await NativeBiometric.getSecureCredentials({ server: registration.server, title: 'HirzPass' });
    if (signal.aborted || creds.username !== registration.credentialId || !/^[a-f0-9]{64}$/.test(creds.password)) {
      throw new VaultUiError('passkey.failed');
    }
    return fromHex(creds.password);
  }

  const credential = await navigator.credentials.get({
    signal,
    publicKey: {
      challenge: random(32),
      rpId: relyingParty(),
      allowCredentials: [{ type: 'public-key', id: registration.credentialId, transports: ['internal'] }],
      userVerification: 'required',
      timeout: 60_000,
      extensions: { prf: { eval: { first: registration.salt } } },
    },
  });
  if (!credential || !(new Uint8Array(credential.response.authenticatorData)[32] & 0x04)) {
    throw new VaultUiError('passkey.failed');
  }
  return extractSecret(credential);
}
export async function removeVaultPasskey(registration) {
  if (isAndroid() && registration?.native) {
    if (registration.method === 'android-keystore') return device.removeVaultUnlock({ id: registration.credentialId });
    await NativeBiometric.deleteCredentials({ server: registration.server ?? 'app.hirz.vault' });
  }
}

export async function verifyVaultDevice(registration, signal) {
  if (isTauri()) {
    await windowsConsent('verify_device', {});
  } else if (isAndroid()) {
    await NativeBiometric.verifyIdentity({
      title: 'HirzPass',
      allowedBiometryTypes: [BiometryType.FINGERPRINT, BiometryType.FACE_AUTHENTICATION, BiometryType.DEVICE_CREDENTIAL],
    });
  } else {
    if (!supportsPasskeys() || !registration?.credentialId || registration.native || registration.method) {
      throw new VaultUiError('totp.setup');
    }
    const credential = await navigator.credentials.get({
      signal,
      publicKey: {
        challenge: random(32),
        rpId: relyingParty(),
        allowCredentials: [{ type: 'public-key', id: registration.credentialId, transports: ['internal'] }],
        userVerification: 'required',
        timeout: 60_000,
      },
    });
    if (!credential || toHex(new Uint8Array(credential.rawId)) !== toHex(new Uint8Array(registration.credentialId)) ||
        !(new Uint8Array(credential.response.authenticatorData)[32] & 0x04)) {
      throw new VaultUiError('passkey.failed');
    }
  }
  if (signal.aborted) throw new VaultUiError('passkey.failed');
}
