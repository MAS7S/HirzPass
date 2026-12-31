/** How long to wait before the next try. After the last one it stays at a minute. */
export const RETRY_DELAYS = [5_000, 15_000, 30_000, 60_000];

/** One try at a time, and a longer wait after each one. Without a failure there is no timer, so nothing is asked regularly. */
export function createRetry(delays = RETRY_DELAYS) {
  let tries = 0;
  let timer;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  return {
    cancel,
    /** A try that waits already stays as it is. */
    later(run) {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, delays[Math.min(tries++, delays.length - 1)]);
    },
    /** It works again, or nobody needs it any more. The next failure begins with the shortest wait. */
    reset() {
      cancel();
      tries = 0;
    },
  };
}
