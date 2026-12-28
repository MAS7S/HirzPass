import test from 'node:test';
import assert from 'node:assert/strict';
import { menuPlace } from '../web/src/wide-layout.js';
import { initials, timeAgo } from '../web/src/laptop-frame.js';

const room = { width: 1400, height: 860 };
const button = (left, top) => ({ left, top, right: left + 40, bottom: top + 44 });

test('a menu opens under its button, on the side nearest to the edge', () => {
  assert.deepEqual(menuPlace(button(1223, 222), { width: 280, height: 300 }, room), { x: 983, y: 272 });
  assert.deepEqual(menuPlace(button(137, 222), { width: 280, height: 300 }, room), { x: 137, y: 272 });
});

test('a menu without room under its button opens above it, or moves until it is inside the window', () => {
  assert.equal(menuPlace(button(1223, 700), { width: 280, height: 300 }, room).y, 394);
  assert.equal(menuPlace(button(1223, 400), { width: 280, height: 600 }, room).y, 252);
  assert.equal(menuPlace(button(1223, 100), { width: 280, height: 900 }, room).y, 8);
  assert.equal(menuPlace(button(1380, 100), { width: 280, height: 100 }, room).x, 1112);
});

test('the menu of a start card opens above it, and under it only without room', () => {
  assert.equal(menuPlace(button(900, 500), { width: 228, height: 260 }, room, true).y, 234);
  assert.equal(menuPlace(button(900, 200), { width: 228, height: 260 }, room, true).y, 250);
});

test('a menu without a button stands in the middle', () => {
  assert.deepEqual(menuPlace(undefined, { width: 400, height: 260 }, room), { x: 500, y: 300 });
});

test('an account without a photo shows two letters', () => {
  assert.equal(initials('sara@example.test'), 'Sa');
  assert.equal(initials('m.ali@example.test'), 'Ma');
  assert.equal(initials('سارة'), 'سا');
  assert.equal(initials(' '), '');
});

test('the last use is told in the words of the language', () => {
  const now = Date.UTC(2026, 0, 31), hour = 3_600_000;
  assert.equal(timeAgo(now - 2 * 24 * hour, 'en', now), '2 days ago');
  assert.equal(timeAgo(now - hour, 'en', now), '1 hour ago');
  assert.equal(timeAgo(now + hour, 'en', now), 'this minute');
  assert.match(timeAgo(now - 3 * 24 * hour, 'ar', now), /أيام/);
});
