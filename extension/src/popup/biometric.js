function randomBytes(size) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('passkey.failed');
  }
  const padded = value.replaceAll('-', '+').replaceAll('_', '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function supportsWebAuthn() {
  return Boolean(
    globalThis.isSecureContext &&
    globalThis.PublicKeyCredential &&
    globalThis.navigator?.credentials?.create &&
    globalThis.navigator?.credentials?.get,
  );
}

export async function detectBiometricPrfSupport() {
  if (!supportsWebAuthn()) return false;
  try {
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      const available = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      if (!available) return false;
    }
    if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
      const capabilities = await PublicKeyCredential.getClientCapabilities();
      if (capabilities && Object.hasOwn(capabilities, 'extension:prf') && capabilities['extension:prf'] === false) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function mapWebAuthnErrorKey(error) {
  const key = error?.message;
  if (typeof key === 'string' && key.startsWith('passkey.')) {
    return key;
  }
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
    return 'passkey.canceled';
  }
  if (error?.name === 'NotSupportedError') {
    return 'passkey.unsupported';
  }
  return 'passkey.failed';
}

function extractPrfSecretBase64Url(credential) {
  const buffer = credential?.getClientExtensionResults?.()?.prf?.results?.first;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== 32) {
    throw new Error('passkey.unsupported');
  }
  const view = new Uint8Array(buffer);
  try {
    return bytesToBase64Url(view);
  } finally {
    view.fill(0);
  }
}

function assertUserVerified(credential) {
  const authData = credential?.response?.authenticatorData;
  if (!(authData instanceof ArrayBuffer) || authData.byteLength < 33) {
    throw new Error('passkey.failed');
  }
  const flags = new Uint8Array(authData)[32];
  if ((flags & 0x04) === 0) {
    throw new Error('passkey.failed');
  }
}

export async function unlockWithWebAuthnPrf({ credentialId, salt }) {
  if (!supportsWebAuthn()) {
    throw new Error('passkey.unsupported');
  }
  const credentialIdBytes = base64UrlToBytes(credentialId);
  const saltBytes = base64UrlToBytes(salt);
  try {
    const credential = await navigator.credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: location.hostname,
        allowCredentials: [
          {
            type: 'public-key',
            id: credentialIdBytes,
            transports: ['internal'],
          },
        ],
        userVerification: 'required',
        timeout: 60_000,
        extensions: {
          prf: {
            eval: {
              first: saltBytes,
            },
          },
        },
      },
    });
    if (!credential) {
      throw new Error('passkey.failed');
    }
    assertUserVerified(credential);
    return extractPrfSecretBase64Url(credential);
  } finally {
    credentialIdBytes.fill(0);
    saltBytes.fill(0);
  }
}

/** The type of an error and nothing else: a message could hold details of the vault. */
export function errorType(error) {
  const own = error?.key ?? error?.message ?? '';
  if (/^(passkey|error|access)\.[A-Za-z]{1,40}$/.test(own)) return own;
  const name = error?.name ?? '';
  return /^[A-Za-z]{1,40}$/.test(name) ? name : 'Error';
}

/**
 * The one way to unlock with a fingerprint, for the popup and the full view. It always asks the person first;
 * the worker opens the vault only with the secret that the verified prompt gives out.
 */
export async function unlockWithFingerprint(send, provider) {
  let prfSecret = '';
  try {
    const params = provider === 'native' ? { ok: true, provider } : await send('hirz:getBiometricParams');
    let result = params;
    if (params.ok && params.provider === 'native') {
      result = await send('hirz:unlockBiometricInline');
    } else if (params.ok) {
      prfSecret = await unlockWithWebAuthnPrf(params);
      result = await send('hirz:unlockWithBiometric', { prfSecret });
    }
    if (result.ok) return result;
    logFailure(result.errorType ?? errorType({ key: result.errorKey }));
    return { ok: false, errorKey: result.nativeUnavailable ? 'passkey.failed' : (result.errorKey || 'passkey.failed') };
  } catch (error) {
    logFailure(errorType(error));
    return { ok: false, errorKey: mapWebAuthnErrorKey(error) };
  } finally {
    prfSecret = '';
  }
}

function logFailure(type) {
  console.warn(`HirzPass fingerprint unlock: ${type}`);
}

export async function enrollWebAuthnPrf({ email = '' } = {}) {
  if (!supportsWebAuthn()) {
    throw new Error('passkey.unsupported');
  }
  const saltBytes = randomBytes(32);
  const userId = randomBytes(32);
  const accountLabel = email || 'HirzPass vault';
  try {
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge: randomBytes(32),
        rp: {
          name: 'HirzPass',
          id: location.hostname,
        },
        user: {
          id: userId,
          name: accountLabel,
          displayName: accountLabel,
        },
        pubKeyCredParams: [-7, -8, -257].map(alg => ({ type: 'public-key', alg })),
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'required',
          userVerification: 'required',
        },
        attestation: 'none',
        timeout: 60_000,
        extensions: {
          prf: {
            eval: {
              first: saltBytes,
            },
          },
        },
      },
    });
    const prf = credential?.getClientExtensionResults?.()?.prf;
    if (!prf?.enabled) {
      throw new Error('passkey.unsupported');
    }
    const rawIdBytes = new Uint8Array(credential.rawId);
    const credentialId = bytesToBase64Url(rawIdBytes);
    rawIdBytes.fill(0);
    const salt = bytesToBase64Url(saltBytes);
    const prfSecret = prf.results?.first
      ? extractPrfSecretBase64Url(credential)
      : await unlockWithWebAuthnPrf({ credentialId, salt });
    return { credentialId, salt, prfSecret };
  } finally {
    saltBytes.fill(0);
    userId.fill(0);
  }
}
