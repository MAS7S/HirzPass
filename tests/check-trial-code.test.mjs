import assert from 'node:assert/strict';
import test from 'node:test';
import { CODE, DATA, findTraces } from '../scripts/check-trial-code.mjs';

const file = (name, text) => ({ name, bytes: Buffer.from(text) });

test('an app without trial code passes', () => {
  assert.deepEqual(findTraces([file('web/src/main.js', 'const user = "person@example.com";')]), []);
});

test('every trace is found in the app and in a finished build', () => {
  for (const mark of [...CODE, ...DATA]) for (const name of ['web/src/main.js', 'dist/assets/main.js']) {
    assert.equal(findTraces([file(name, `x="${mark}"`)]).length, 1, name);
  }
});

test('tests may have made-up people, but no code of the preview', () => {
  assert.deepEqual(findTraces([file('web/tests/sign-in.py', DATA[0]), file('tests/a.test.mjs', DATA[3])]), []);
  assert.equal(findTraces([file('web/tests/sign-in.py', CODE[0])]).length, 1);
});
