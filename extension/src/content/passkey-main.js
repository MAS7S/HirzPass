const denied = 'The operation either timed out or was not allowed.';

function encode(value) {
  if (!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) throw new TypeError();
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
  if (!bytes.length || bytes.length > 65536) throw new TypeError();
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)).buffer;
}

// Preserve the original dictionary, signal and BufferSources for native fallback.
// Send only the WebAuthn fields supported by this authenticator.
function serialize(method, pk) {
  const create = method === 'create';
  const list = create ? pk.excludeCredentials : pk.allowCredentials;
  if (list && (!Array.isArray(list) || list.length > 256)) return null;
  const ids = (list ?? []).map(item => {
    if (item.type !== 'public-key' || item.id.byteLength > 1023) throw new TypeError();
    return encode(item.id);
  });
  const challenge = encode(pk.challenge);
  if (!create) return { challenge, rpId: pk.rpId, allowCredentials: ids };
  return {
    challenge, rp: { id: pk.rp.id, name: pk.rp.name },
    user: { id: encode(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
    pubKeyCredParams: pk.pubKeyCredParams.map(({ type, alg }) => ({ type, alg })),
    authenticatorSelection: { authenticatorAttachment: pk.authenticatorSelection?.authenticatorAttachment },
    excludeCredentials: ids, extensions: { credProps: pk.extensions?.credProps === true },
  };
}

function wrap(prototype, fields) {
  const object = Object.create(prototype);
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(object, key, { value, enumerable: typeof value !== 'function' });
  }
  return object;
}

export function publicCredential(data) {
  const r = data.response;
  const clientDataJSON = decode(r.clientDataJSON);
  const response = r.attestationObject
    ? wrap(AuthenticatorAttestationResponse.prototype, {
        clientDataJSON, attestationObject: decode(r.attestationObject),
        getAuthenticatorData: () => decode(r.authenticatorData),
        getPublicKey: () => decode(r.publicKey),
        getPublicKeyAlgorithm: () => r.publicKeyAlgorithm,
        getTransports: () => [...r.transports],
      })
    : wrap(AuthenticatorAssertionResponse.prototype, {
        clientDataJSON, authenticatorData: decode(r.authenticatorData), signature: decode(r.signature),
        userHandle: r.userHandle == null ? null : decode(r.userHandle),
      });
  return wrap(PublicKeyCredential.prototype, {
    id: data.id, rawId: decode(data.rawId), type: 'public-key', authenticatorAttachment: 'platform', response,
    getClientExtensionResults: () => structuredClone(data.clientExtensionResults),
    toJSON: () => structuredClone(data),
  });
}

export function installPasskeys() {
  if (!window.isSecureContext || window.top !== window || !navigator.credentials || !window.PublicKeyCredential) return;
  const credentials = navigator.credentials;
  const pending = new Map();
  let channel;
  let token;
  let enabled;
  let ready;
  const connected = new Promise(resolve => { ready = resolve; });
  function connect(event) {
    if (!event.isTrusted || event.source !== window || event.origin !== location.origin ||
        event.data?.kind !== 'hirz:channel' || !event.ports[0] ||
        !/^[a-f0-9-]{36}$/.test(event.data.token)) return;
    event.stopImmediatePropagation();
    window.removeEventListener('message', connect, true);
    token = event.data.token;
    channel = event.ports[0];
    channel.onmessage = ({ data }) => {
      if (data?.token !== token) return;
      if (typeof data.enabled === 'boolean') {
        enabled = data.enabled;
        ready();
        return;
      }
      pending.get(data.id)?.(data);
    };
  }
  window.addEventListener('message', connect, true);
  const startup = setTimeout(() => {
    window.removeEventListener('message', connect, true);
    enabled = false;
    ready();
  }, 2000);
  connected.then(() => clearTimeout(startup));

  for (const method of ['create', 'get']) {
    const original = credentials[method].bind(credentials);
    Object.defineProperty(credentials, method, { configurable: true, writable: true, value(options) {
      const browser = () => original(options);
      if (enabled === false || !options?.publicKey || ['conditional', 'silent'].includes(options.mediation) ||
          options.password || options.federated || options.identity || options.otp || options.digital ||
          options.publicKey.extensions && Object.keys(options.publicKey.extensions).some(key => key !== 'credProps') ||
          options.publicKey.authenticatorSelection?.authenticatorAttachment === 'cross-platform') return browser();
      const { signal, publicKey } = options;
      if (signal != null && !(signal instanceof AbortSignal)) return browser();
      if (signal?.aborted) return Promise.reject(signal.reason);
      let request;
      try { request = serialize(method, publicKey); } catch { return browser(); }
      if (!request) return browser();
      const timeout = Math.min(300_000, Math.max(1, Number(publicKey.timeout) || 120_000));
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const abort = () => finish({ error: 'AbortError' });
        const timer = setTimeout(() => finish({ error: 'NotAllowedError' }), timeout);
        function finish(result) {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          try {
            if (result.error) {
              channel?.postMessage({ token, id, cancel: true });
              reject(signal?.aborted ? signal.reason : new DOMException(denied, result.error));
            } else resolve(result.fallback ? browser() : publicCredential(result.credential));
          } catch (error) { reject(error); }
        }
        pending.set(id, finish);
        signal?.addEventListener('abort', abort, { once: true });
        connected.then(() => {
          if (!pending.has(id)) return;
          if (!enabled) return finish({ fallback: true });
          channel.postMessage({ token, id, method, options: request });
        }).catch(() => finish({ fallback: true }));
      });
    } });
  }
  window.addEventListener('pagehide', () => {
    for (const finish of pending.values()) finish({ error: 'NotAllowedError' });
  });
}

if (typeof window !== 'undefined') installPasskeys();
