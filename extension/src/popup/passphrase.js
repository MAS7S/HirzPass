import { wordlist } from '../../../web/src/tools/passphrase-words.js';

// Mirrors the main app's word generator so passphrases look the same everywhere.
const SUBSTITUTIONS = { a: '4', b: '8', e: '3', i: '1', o: '0', s: '5', t: '7' };
const SEPARATORS = new Set(['-', '.', '_', ' ']);

function randomBelow(limit) {
  const range = 2 ** 32;
  const ceiling = range - (range % limit);
  const sample = new Uint32Array(1);
  do globalThis.crypto.getRandomValues(sample); while (sample[0] >= ceiling);
  return sample[0] % limit;
}

export function generatePassphrase({ count = 5, separator = '-', uppercase = true, digits = true } = {}) {
  const total = Math.min(10, Math.max(3, Math.trunc(Number(count)) || 5));
  const joiner = SEPARATORS.has(separator) ? separator : '-';
  const words = Array.from({ length: total }, () => wordlist[randomBelow(wordlist.length)]);
  if (uppercase) {
    const index = randomBelow(words.length);
    words[index] = words[index][0].toUpperCase() + words[index].slice(1);
  }
  if (digits) {
    const choices = words.flatMap((word, index) => Array.from(word, (letter, position) =>
      ({ index, position, replacement: SUBSTITUTIONS[letter.toLowerCase()] })).filter(choice => choice.replacement));
    if (choices.length) {
      const { index, position, replacement } = choices[randomBelow(choices.length)];
      words[index] = words[index].slice(0, position) + replacement + words[index].slice(position + 1);
    } else {
      words[words.length - 1] += randomBelow(10);
    }
  }
  return words.join(joiner);
}
