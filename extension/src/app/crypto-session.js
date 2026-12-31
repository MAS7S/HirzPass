import { VaultUiError } from '../../../web/src/errors.js';
import { CryptoSession as PageSession } from '../../../web/src/crypto/session.js?original';
import { sendBackgroundMessage } from '../popup/rpc.js';
import { pack, unpack } from './bytes.js';

// These need no open vault. They run in a worker of the page, so the background worker stays free for autofill.
const DETACHED = new Set(['changeMasterPassword', 'verifyPassword', 'verifyPasskey', 'prepareRecoveryReset', 'recoverHeader', 'verifyBackup']);

let leaving = false;
// This runs before the app hears about it: closing the popup or a tab must not lock the vault for the others.
globalThis.addEventListener?.('pagehide', () => { leaving = true; });
globalThis.addEventListener?.('pageshow', () => { leaving = false; });

const using = new Set();
let leftOpen = false; // A session of this page closed while another one was using or opening the vault.
/** Whether this page has the shared vault open, or is just opening it. */
export const usesSharedVault = () => using.size > 0;

let settled = () => {};
/** Runs after this page tried to open the vault. Another page may have opened or locked it at the same moment. */
export function onSettled(handler) { settled = handler; }

/** Same calls as in the app. The open vault itself is the one of the background worker, which every page shares. */
export class CryptoSession {
  #page;
  #closed = false;
  #open = false;

  /** Uses the vault that is already open, or gives nothing when it is locked. */
  static async attach() {
    const status = await sendBackgroundMessage('hirz:vaultStatus');
    if (!status.ok || !status.unlocked) return undefined;
    const session = new CryptoSession();
    session.#open = true;
    session.vaultId = status.vaultId;
    return session;
  }

  /** Marks an attached vault as the one this page shows. */
  hold() { using.add(this); }

  async #detached(op, args) {
    this.#page ??= new PageSession();
    return this.#page.call(op, ...args);
  }

  async #openShared(action, payload) {
    using.add(this);
    try {
      const result = await sendBackgroundMessage(action, payload);
      if (!result.ok) throw result.raw ? new Error(result.raw) : new VaultUiError(result.errorKey ?? 'error.generic');
      this.#open = true;
    } catch (error) {
      using.delete(this);
      throw error;
    } finally {
      setTimeout(() => settled(), 700);
    }
  }

  async call(op, ...args) {
    if (this.#closed) throw new VaultUiError('error.locked');
    if (DETACHED.has(op)) return this.#detached(op, args);
    if (op === 'wrapPasskey') {
      const [secret, password, header] = args;
      if (secret.byteLength) return this.#detached(op, args);
      // Windows Hello keeps this secret, and the background worker finishes even when the popup closes meanwhile.
      const masterPassword = new TextDecoder().decode(password);
      password.fill(0);
      const result = await sendBackgroundMessage('hirz:enrollNativeBiometric',
        { masterPassword, vaultId: header.vaultId, ...nativeRegistration });
      if (!result.ok) throw new VaultUiError(result.errorKey ?? 'passkey.failed');
      return result.envelope;
    }
    if (op === 'create' || op === 'restore') {
      const copy = pack(args[0]);
      const result = await this.#detached(op, args);
      const header = op === 'create' ? result : result.header;
      await this.#openShared('hirz:vaultOpen', { password: copy, header });
      await this.#page.close();
      this.#page = undefined;
      return result;
    }
    if (op === 'unlock') {
      const [password, header] = args;
      const packed = pack(password);
      password.fill(0);
      return this.#openShared('hirz:vaultOpen', { password: packed, header });
    }
    if (op === 'unlockPasskey') {
      const [secret, header, envelope] = args;
      // An empty secret means that the background worker has opened the vault itself, with Windows Hello.
      const packed = secret.byteLength ? pack(secret) : undefined;
      secret.fill(0);
      return this.#openShared('hirz:vaultOpen', { secret: packed, header, envelope });
    }
    if (!this.#open) throw new VaultUiError('error.locked');
    const result = await sendBackgroundMessage('hirz:vaultCall', { op, args: args.map(pack) });
    if (this.#closed) throw new VaultUiError('error.locked');
    if (!result.ok) throw result.raw ? new Error(result.raw) : new VaultUiError(result.errorKey ?? 'error.generic');
    return unpack(result.value);
  }

  /** Locking in one page locks everywhere. Leaving a page does not. */
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    using.delete(this);
    const wasOpen = this.#open || leftOpen;
    this.#open = false;
    // The password and the fingerprint can open it at the same moment. The one that came second locks nothing.
    leftOpen = wasOpen && using.size > 0;
    const locks = wasOpen && !leftOpen;
    await this.#page?.close();
    if (locks && !leaving) await sendBackgroundMessage('hirz:lockVault');
  }

  /** Lets go of a vault that is locked already, or that this page does not show after all. */
  release() {
    this.#open = leftOpen = false;
    using.delete(this);
  }
}

let nativeRegistration = {};
/** The next `wrapPasskey` with an empty secret belongs to this registration. */
export function useNativeRegistration(registration) { nativeRegistration = registration; }
