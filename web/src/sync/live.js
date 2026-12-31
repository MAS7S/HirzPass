import { reached } from './replica.js';

/**
 * Tells an open vault at once when the cloud has something newer. `observe(changed, ended)` reports when the newest record
 * of the cloud was written, `synced()` how far this device has read. A device hears about its own uploads as well, and does
 * nothing then. One report starts one sync at most. What that sync could not read waits for the regular sync, which stays,
 * and which starts this watch again after it ended.
 */
export function createLiveWatch({ pause = 1000 } = {}) {
  let current;

  async function take(watch, { idle, synced, sync }) {
    if (watch.busy) return;
    watch.busy = true;
    try {
      while (current === watch && watch.newest) {
        await idle(); // A sync that runs already may bring it.
        const newest = watch.newest;
        watch.newest = undefined;
        if (reached(await synced(), newest) || current !== watch) continue;
        await sync();
        await new Promise(done => setTimeout(done, pause)); // Another device can upload many records one after the other.
      }
    } catch {
      // The regular sync tries again.
    } finally {
      watch.busy = false;
    }
  }

  function stop() {
    const watch = current;
    current = undefined;
    try {
      watch?.stop?.();
    } catch {
      // A broken connection cannot end its watch, and must not keep a vault from locking. Nothing listens any more.
    }
  }

  return {
    stop,
    /** Does nothing while the watch of the same `key` runs. */
    start(key, { observe, ...work }) {
      if (current?.key === key) return;
      stop();
      const watch = { key };
      current = watch;
      const ended = () => { if (current === watch) current = undefined; };
      try {
        watch.stop = observe(newest => {
          if (current !== watch) return;
          watch.newest = newest;
          void take(watch, work);
        }, ended);
      } catch {
        ended(); // The sync that wanted the watch must not fail with it.
      }
    },
  };
}
