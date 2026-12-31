import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveWatch, keepWatch } from '../web/src/sync/live.js';
import { createRetry, RETRY_DELAYS } from '../web/src/sync/retry.js';

const at = (seconds, nanoseconds = 0) => ({ seconds, nanoseconds });
const settle = () => new Promise(done => setTimeout(done, 20));

/** One open vault. A sync reads everything that the cloud has at that moment. */
function vault(live, key = {}) {
  const state = { cloud: undefined, cursor: at(10), syncs: 0, stopped: 0, idle: Promise.resolve(), key };
  state.start = () => live.start(key, {
    observe: (changed, ended) => {
      state.changed = time => { state.cloud = time; changed(time); };
      state.ended = ended;
      state.starts = (state.starts ?? 0) + 1;
      return () => { state.stopped++; };
    },
    idle: () => state.idle,
    synced: async () => state.cursor,
    sync: async () => { state.syncs++; await state.during?.(); state.cursor = state.cloud; },
  });
  state.start();
  return state;
}

test('a newer record in the cloud starts a sync at once, and one that was read already does not', async () => {
  const open = vault(createLiveWatch({ pause: 0 }));
  open.changed(at(10));
  open.changed(at(9, 999));
  await settle();
  assert.equal(open.syncs, 0);
  open.changed(at(10, 1));
  await settle();
  assert.equal(open.syncs, 1);
  open.changed(at(11));
  await settle();
  assert.equal(open.syncs, 2);
});

test('an own upload needs no second sync', async () => {
  const open = vault(createLiveWatch({ pause: 0 }));
  let finish;
  open.idle = new Promise(done => { finish = done; });
  open.changed(at(20)); // The answer about the upload arrives while the sync that made it still runs.
  await settle();
  open.cursor = at(20);
  finish();
  await settle();
  assert.equal(open.syncs, 0);
});

test('many changes one after the other need few syncs, and the last one is not missed', async () => {
  const open = vault(createLiveWatch({ pause: 0 }));
  open.during = settle;
  for (let second = 11; second <= 60; second++) open.changed(at(second));
  await settle();
  open.changed(at(61));
  await settle();
  await settle();
  await settle();
  assert.deepEqual([open.cursor, open.syncs <= 2], [at(61), true]);
});

test('nothing is read for a vault that was locked, also when the answer comes late', async () => {
  const live = createLiveWatch({ pause: 0 });
  const open = vault(live);
  let finish;
  open.idle = new Promise(done => { finish = done; });
  open.changed(at(20));
  live.stop();
  live.stop();
  finish();
  open.changed(at(21));
  await settle();
  assert.deepEqual([open.syncs, open.stopped], [0, 1]);
});

test('the same vault is watched once, another one ends that, and a watch that ended starts again', async () => {
  const live = createLiveWatch({ pause: 0 });
  const first = vault(live);
  first.start();
  assert.deepEqual([first.starts, first.stopped], [1, 0]);
  first.ended();
  first.start();
  assert.equal(first.starts, 2);
  const second = vault(live);
  assert.equal(first.stopped, 1);
  first.ended(); // Late, and about the vault before.
  second.start();
  assert.equal(second.starts, 1);
  first.changed(at(30));
  second.changed(at(30));
  await settle();
  assert.deepEqual([first.syncs, second.syncs], [0, 1]);
});

test('a sync that failed does not end the watch', async () => {
  const open = vault(createLiveWatch({ pause: 0 }));
  open.during = () => { throw new Error('unavailable'); };
  open.changed(at(11));
  await settle();
  open.during = undefined;
  open.changed(at(12));
  await settle();
  assert.deepEqual([open.syncs, open.cursor], [2, at(12)]);
});

test('a watch that cannot start harms nothing, and the next sync starts it', () => {
  const live = createLiveWatch();
  const starts = [];
  live.start('vault', { observe: () => { starts.push('failed'); throw new Error('closed'); } });
  live.start('vault', { observe: () => { starts.push('works'); return () => starts.push('stopped'); } });
  live.stop();
  assert.deepEqual(starts, ['failed', 'works', 'stopped']);
});

test('a connection that is broken for good keeps no vault from locking', async () => {
  const live = createLiveWatch({ pause: 0 });
  let changed;
  let syncs = 0;
  live.start('vault', {
    observe: report => { changed = report; return () => { throw new Error('INTERNAL ASSERTION FAILED'); }; },
    idle: () => {}, synced: async () => at(1), sync: () => { syncs++; },
  });
  live.stop(); // `lock()` calls it.
  changed(at(2));
  await settle();
  assert.equal(syncs, 0);
});

test('a sync that could read nothing new is not repeated without another change', async () => {
  const open = vault(createLiveWatch({ pause: 0 }));
  open.changed(at(11));
  open.during = () => { open.cloud = open.cursor; }; // As when the page is offline, or a record is damaged.
  await settle();
  await settle();
  assert.deepEqual([open.syncs, open.cursor], [1, at(10)]);
});

test('a failure is tried again after 5, 15, 30 and 60 seconds, and there is no timer without one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = createRetry();
  let runs = 0;
  const fail = () => { runs++; retry.later(fail); };
  t.mock.timers.tick(600_000);
  assert.equal(runs, 0);
  retry.later(fail);
  retry.later(() => assert.fail('Only one try waits'));
  for (const wait of [5_000, 15_000, 30_000, 60_000, 60_000, 60_000]) {
    const before = runs;
    t.mock.timers.tick(wait - 1);
    assert.equal(runs, before);
    t.mock.timers.tick(1);
    assert.equal(runs, before + 1);
  }
  assert.deepEqual(RETRY_DELAYS, [5_000, 15_000, 30_000, 60_000]);
  retry.reset(); // It worked, or the vault is locked.
  t.mock.timers.tick(600_000);
  assert.equal(runs, 6);
  retry.later(fail);
  t.mock.timers.tick(5_000);
  assert.equal(runs, 7);
});

test('a watch that ended with an error starts again by itself, with one sync also when nothing seems new', async () => {
  const open = vault(createLiveWatch({ pause: 0, delays: [30] }));
  open.changed(at(10));
  open.ended(new Error('resource-exhausted'));
  await settle();
  assert.deepEqual([open.starts, open.syncs], [1, 0]);
  await settle();
  assert.equal(open.starts, 2);
  open.changed(at(10));
  open.changed(at(10));
  await settle();
  assert.equal(open.syncs, 1);
  open.changed(undefined); // The vault has no records.
  await settle();
  assert.equal(open.syncs, 1);
});

test('the sync after a restart also runs for a vault without records', async () => {
  const open = vault(createLiveWatch({ pause: 0, delays: [0] }));
  open.ended(new Error('unavailable'));
  await settle();
  open.changed(undefined);
  await settle();
  assert.deepEqual([open.starts, open.syncs], [2, 1]);
});

test('a watch that a sync started again does not start a second time after its wait', async () => {
  const live = createLiveWatch({ pause: 0, delays: [30] });
  const open = vault(live);
  open.ended(new Error('unavailable'));
  open.start();
  assert.equal(open.starts, 2);
  await settle();
  await settle();
  assert.equal(open.starts, 2);
});

test('a watch that the server refused waits, also when a sync works meanwhile', async () => {
  const open = vault(createLiveWatch({ pause: 0, delays: [30] }));
  open.ended({ code: 'permission-denied' });
  open.start();
  assert.equal(open.starts, 1);
  await settle();
  await settle();
  assert.equal(open.starts, 2);
});

test('a locked vault is not watched again, also when its watch ended just before', async () => {
  const live = createLiveWatch({ pause: 0, delays: [0] });
  const open = vault(live);
  assert.equal(live.has(open.key), true);
  open.ended(new Error('unavailable'));
  assert.equal(live.has(open.key), true);
  live.stop();
  await settle();
  assert.deepEqual([open.starts, open.syncs, live.has(open.key)], [1, 0, false]);
});

test('every error is told at once, and the wait grows until a watch worked for a while', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const starts = [], errors = [];
  let ended;
  const kept = keepWatch((_, end) => { starts.push(Date.now()); ended = end; return () => {}; }, {
    changed: () => {}, failed: error => errors.push(error.code),
  });
  ended({ code: 'permission-denied' });
  assert.deepEqual(errors, ['permission-denied']);
  t.mock.timers.tick(5_000);
  ended({ code: 'internal' });
  t.mock.timers.tick(15_000);
  assert.deepEqual(starts, [0, 5_000, 20_000]);
  t.mock.timers.tick(60_000);
  ended({ code: 'internal' });
  t.mock.timers.tick(5_000);
  assert.deepEqual(starts, [0, 5_000, 20_000, 85_000]);
  kept.stop();
  ended({ code: 'internal' }); // Late.
  t.mock.timers.tick(600_000);
  assert.deepEqual([starts.length, errors.length], [4, 3]);
});
