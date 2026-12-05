import { VaultUiError } from '../errors.js';

const maxDelay = 60_000;
const maxFailures = 9;

export function vaultAttempts(storage, locks, now = Date.now) {
  const fallback = new Map();
  const active = new Set();

  function remember(key, state) {
    try {
      if (state) storage().setItem(key, JSON.stringify(state));
      else storage().removeItem(key);
      if (state) fallback.set(key, { state });
      else fallback.delete(key);
    } catch {
      // Reads may still succeed and return a stale value after a rejected write.
      fallback.set(key, { state, unsaved: true });
    }
  }

  return async (vaultId, method, verify) => {
    const key = `hirz.attempts.${vaultId}.${method}`;
    const attempt = async () => {
      const cached = fallback.get(key);
      let previous = cached?.state;
      if (!cached?.unsaved) {
        try { previous = JSON.parse(storage().getItem(key)); } catch {}
      }
      const failures = Number.isInteger(previous?.failures)
        ? Math.max(0, Math.min(maxFailures, previous.failures)) : 0;
      const remaining = previous?.until - now();
      if (remaining > 0 && remaining <= maxDelay) throw new VaultUiError('vault.tryAgainLater');

      try {
        const result = await verify();
        remember(key, undefined);
        return result;
      } catch (error) {
        if ((error?.message ?? error) !== 'vault authentication failed') throw error;
        const count = Math.min(failures + 1, maxFailures);
        const delay = count < 3 ? 0 : Math.min(maxDelay, 1000 * 2 ** (count - 3));
        const state = { failures: count, until: now() + delay };
        remember(key, state);
        throw error;
      }
    };

    if (locks) return locks.request(key, attempt);
    if (active.has(key)) throw new VaultUiError('vault.tryAgainLater');
    active.add(key);
    try {
      return await attempt();
    } finally {
      active.delete(key);
    }
  };
}
