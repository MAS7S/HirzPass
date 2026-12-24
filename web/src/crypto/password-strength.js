import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import { adjacencyGraphs, dictionary } from '@zxcvbn-ts/language-common';
import arabicFirstNames from '@zxcvbn-ts/language-ar/dist/firstnames.json.mjs';
import arabicLastNames from '@zxcvbn-ts/language-ar/dist/lastnames.json.mjs';
import englishFirstNames from '@zxcvbn-ts/language-en/dist/firstnames.json.mjs';

// Passwords an attacker needs fewer than ten billion guesses for are weak.
const MIN_GUESSES_LOG10 = 10;
const MIN_LENGTH = 12;

let estimator;

/** Splits a title, username or address into the words people reuse in passwords. */
function personalWords(values) {
  const words = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const word of value.toLowerCase().slice(0, 500).split(/[^\p{L}\p{N}]+/u)) {
      if (word.length >= 3) words.add(word);
    }
  }
  return [...words].slice(0, 50);
}

/**
 * Says whether a password is easy to guess, from its words, names, dates and
 * patterns. `context` holds values of the same account, such as its title.
 * Everything runs on the device; the password is not kept or sent.
 */
export function isWeakPassword(password, context = []) {
  if (password.length < MIN_LENGTH || new Set(password).size < 5) return true;
  // The word lists take a moment to unpack, so only do it when first needed.
  estimator ??= new ZxcvbnFactory({
    dictionary: { ...dictionary, arabicFirstNames, arabicLastNames, englishFirstNames },
    graphs: adjacencyGraphs,
  });
  return estimator.check(password, personalWords(context)).guessesLog10 < MIN_GUESSES_LOG10;
}
