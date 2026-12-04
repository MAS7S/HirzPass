import { VaultUiError } from '../errors.js';
export class CryptoSession {
  #worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  #pending = new Map();
  #nextId = 0;

  constructor() {
    this.#worker.onmessage = ({ data }) => {
      const call = this.#pending.get(data.id);
      this.#pending.delete(data.id);
      if (data.error) call?.reject(new Error(data.error));
      else call?.resolve(data.value);
    };
    const fail = () => this.#dispose(new VaultUiError('error.cryptoStart'));
    this.#worker.onerror = fail;
    this.#worker.onmessageerror = fail;
  }

  call(op, ...args) {
    if (!this.#worker) return Promise.reject(new VaultUiError('error.locked'));
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      this.#pending.set(id, { resolve, reject });
      const secrets = args.filter(value => value instanceof Uint8Array);
      const transfers = secrets.map(secret => secret.buffer);
      try {
        this.#worker.postMessage({ id, op, args }, transfers);
      } catch (error) {
        this.#pending.delete(id);
        for (const secret of secrets) if (secret.byteLength) secret.fill(0);
        reject(error);
      }
    });
  }

  async close() {
    if (!this.#worker) return;
    let timeout;
    try {
      await Promise.race([this.call('lock'), new Promise(resolve => { timeout = setTimeout(resolve, 400); })]);
    } catch {
      // Termination also releases the worker on initialization failure.
    } finally {
      clearTimeout(timeout);
      this.#dispose(new VaultUiError('error.locked'));
    }
  }

  #dispose(error) {
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const entry of this.#pending.values()) entry.reject(error);
    this.#pending.clear();
  }
}
