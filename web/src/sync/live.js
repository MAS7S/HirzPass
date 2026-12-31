import { reached } from './replica.js';
import { createRetry } from './retry.js';

/**
 * Keeps one watch of the server alive. After an error it starts again, after a short wait first and then after longer ones.
 * `changed(value, again)` tells with `again` that this is the first answer after such a start, so something may have been
 * missed. `failed` hears about every error at once.
 */
export function keepWatch(observe, { changed, failed = () => {}, delays, steady = 60_000 }) {
  const retry = createRetry(delays);
  let current, refused = false;

  function begin(again) {
    refused = false;
    const watch = { again, since: Date.now() };
    current = watch;
    const ended = error => {
      if (current !== watch) return;
      current = undefined;
      refused = error?.code === 'permission-denied';
      if (Date.now() - watch.since >= steady) retry.reset(); // It worked, so this is a new problem.
      retry.later(() => begin(true));
      failed(error);
    };
    try {
      watch.stop = observe(value => {
        if (current !== watch) return;
        const { again: missed } = watch;
        watch.again = false;
        changed(value, missed);
      }, ended);
    } catch (error) {
      ended(error); // Whoever wanted the watch must not fail with it.
    }
  }

  begin(false);
  return {
    /** Starts a watch that has ended at once, without the wait. One that the server refused waits, or it could go in circles. */
    resume(next) {
      if (current || refused) return;
      observe = next;
      retry.cancel();
      begin(false);
    },
    stop() {
      const watch = current;
      current = undefined;
      retry.reset();
      try {
        watch?.stop?.();
      } catch {
        // A broken connection cannot end its watch, and must not keep a vault from locking. Nothing listens any more.
      }
    },
  };
}

/**
 * Tells an open vault at once when the cloud has something newer. `observe(changed, ended)` reports when the newest record
 * of the cloud was written, `synced()` how far this device has read. A device hears about its own uploads as well, and does
 * nothing then. One report starts one sync at most. What that sync could not read waits for the next one. A watch that ended
 * with an error starts again by itself, with one sync, or at once with a sync that worked.
 */
export function createLiveWatch({ pause = 1000, delays, steady } = {}) {
  let current;

  async function take(watch, { idle, synced, sync }) {
    if (watch.busy) return;
    watch.busy = true;
    try {
      while (current === watch && (watch.newest || watch.missed)) {
        await idle(); // A sync that runs already may bring it.
        const { newest, missed } = watch;
        watch.newest = watch.missed = undefined;
        if (!missed && reached(await synced(), newest) || current !== watch) continue;
        await sync();
        await new Promise(done => setTimeout(done, pause)); // Another device can upload many records one after the other.
      }
    } catch {
      // The next sync tries again.
    } finally {
      watch.busy = false;
    }
  }

  function stop() {
    const watch = current;
    current = undefined;
    watch?.kept?.stop();
  }

  return {
    stop,
    /** Whether the watch of this `key` was started. One that ended with an error still counts, because it starts again. */
    has: key => current?.key === key,
    /** Does nothing while the watch of the same `key` runs. */
    start(key, { observe, failed, ...work }) {
      if (current?.key === key) return current.kept?.resume(observe);
      stop();
      const watch = { key };
      current = watch;
      watch.kept = keepWatch(observe, {
        failed, delays, steady,
        changed: (newest, missed) => {
          if (current !== watch) return;
          watch.newest = newest;
          watch.missed ||= missed;
          void take(watch, work);
        },
      });
    },
  };
}
