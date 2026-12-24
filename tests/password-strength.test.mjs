import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { isWeakPassword } from '../web/src/crypto/password-strength.js';

test('passwords built from common words, names, dates or patterns are weak', () => {
  for (const password of [
    'iloveyou2024', 'Summer2024!!', 'Mohammed1990', 'Ahmed@123456', 'P@ssword1234', 'welcome12345',
    'abcdefghijkl', 'qazwsxedcrfv', '0501234567890', 'محمد123456789', 'password1234', 'ilovemymother',
  ]) assert.equal(isWeakPassword(password), true, password);
});

test('short passwords and ones with very few different characters are still weak', () => {
  assert.equal(isWeakPassword('x7$Kp9!qLm2'), true);
  assert.equal(isWeakPassword('aZ9!'.repeat(6)), true);
});

test('strong passwords and passphrases are not reported', () => {
  for (const password of ['kV8#rT2!mQ9zLw', 'velvet-crane-piano-orbit', 'correct-horse-battery-staple', 'x'.repeat(5) + 'kV8#rT2!mQ9zLw']) {
    assert.equal(isWeakPassword(password), false, password);
  }
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
  for (let count = 0; count < 300; count++) {
    const password = Array.from({ length: 16 }, () => letters[randomInt(letters.length)]).join('');
    assert.equal(isWeakPassword(password), false, password);
  }
});

test('the name of the site and the user make a password easier to guess', () => {
  assert.equal(isWeakPassword('Hirzpass2024!'), false);
  assert.equal(isWeakPassword('Hirzpass2024!', ['HirzPass']), true);
  assert.equal(isWeakPassword('Hirzpass2024!', ['', undefined, 'https://www.hirzpass.example/login']), true);
  // The words of one account do not affect the next one.
  assert.equal(isWeakPassword('Hirzpass2024!'), false);
});

test('very long passwords are checked quickly', () => {
  const start = performance.now();
  for (const text of ['a1b2', 'password', '19901990', 'ab!']) isWeakPassword(text.repeat(2500), [text.repeat(100)]);
  assert.ok(performance.now() - start < 3000);
});
