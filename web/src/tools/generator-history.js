import { wordlist } from './passphrase-words.js';

const HISTORY_AGE = 90 * 24 * 60 * 60 * 1000;
const HISTORY_LIMIT = 200;
const substitutions = { a: '4', b: '8', e: '3', i: '1', o: '0', s: '5', t: '7' };

function randomBelow(limit) {
  const range = 2 ** 32;
  const ceiling = range - range % limit;
  const sample = new Uint32Array(1);
  do crypto.getRandomValues(sample); while (sample[0] >= ceiling);
  return sample[0] % limit;
}

export function generateWords(count, separator, uppercase, digits) {
  const words = Array.from({ length: count }, () => wordlist[randomBelow(wordlist.length)]);
  if (uppercase) {
    const index = randomBelow(words.length);
    words[index] = words[index][0].toUpperCase() + words[index].slice(1);
  }
  if (digits) {
    const choices = words.flatMap((word, index) => Array.from(word, (letter, position) =>
      ({ index, position, replacement: substitutions[letter.toLowerCase()] })).filter(choice => choice.replacement));
    if (choices.length) {
      const { index, position, replacement } = choices[randomBelow(choices.length)];
      words[index] = words[index].slice(0, position) + replacement + words[index].slice(position + 1);
    } else {
      words[words.length - 1] += randomBelow(10);
    }
  }
  return words.join(separator);
}

const historyKey = profileId => `hirz.generator-history.${profileId}`;

function writeHistory(key, entries) {
  if (entries.length) localStorage.setItem(key, JSON.stringify(entries));
  else localStorage.removeItem(key);
}

export function recentGeneratorHistory(entries, now = Date.now()) {
  return (Array.isArray(entries) ? entries : [])
    .filter(entry => typeof entry?.id === 'string' && entry.envelope &&
      Number.isSafeInteger(entry.createdAt) && entry.createdAt >= now - HISTORY_AGE)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, HISTORY_LIMIT);
}

export function readGeneratorHistory(profileId, now = Date.now()) {
  const key = historyKey(profileId);
  const stored = localStorage.getItem(key);
  if (!stored) return [];
  let entries;
  try {
    entries = JSON.parse(stored);
  } catch {
    entries = [];
  }
  const recent = recentGeneratorHistory(entries, now);
  if (JSON.stringify(recent) !== stored) writeHistory(key, recent);
  return recent;
}

export function addGeneratorHistory(profileId, entry) {
  const entries = readGeneratorHistory(profileId);
  writeHistory(historyKey(profileId), [entry, ...entries.filter(previous => previous.id !== entry.id)].slice(0, HISTORY_LIMIT));
}

export function deleteGeneratorHistory(profileId, id) {
  if (!id) {
    localStorage.removeItem(historyKey(profileId));
    return;
  }
  writeHistory(historyKey(profileId), readGeneratorHistory(profileId).filter(entry => entry.id !== id));
}
