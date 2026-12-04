import { VaultUiError } from '../errors.js';

const maxDelay = 60_000;
const maxFailures = 9;

export function vaultAttempts(storage, locks, now = Date.now) {
  const fallback = new Map();

  return async (vaultId, method, verify) => {
    const key = `hirz.attempts.${vaultId}.${method}`;
    const attempt = async () => {
      let previous = fallback.get(key);
      try {
        previous = JSON.parse(storage().getItem(key));
      } catch {
        // Keep a per-window delay when browser storage is unavailable.
      }
      const failures = Number.isInteger(previous?.failures)
        ? Math.max(0, Math.min(maxFailures, previous.failures)) : 0;
      const remaining = previous?.until - now();
      if (remaining > 0 && remaining <= maxDelay) throw new VaultUiError('vault.tryAgainLater');

      try {
        const result = await verify();
        fallback.delete(key);
        try { storage().removeItem(key); } catch {}
        return result;
      } catch (error) {
        if (error?.message !== 'vault authentication failed') throw error;
        const count = Math.min(failures + 1, maxFailures);
        const delay = count < 3 ? 0 : Math.min(maxDelay, 1000 * 2 ** (count - 3));
        const state = { failures: count, until: now() + delay };
        fallback.set(key, state);
        try { storage().setItem(key, JSON.stringify(state)); } catch {}
        throw error;
      }
    };

    return locks ? locks.request(key, attempt) : attempt();
  };
}
