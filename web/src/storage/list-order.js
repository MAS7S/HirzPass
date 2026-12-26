/** The heading of a title in the list: its first letter, or # for anything else. */
export function groupLetter(title, language) {
  const first = Array.from((title ?? '').trim())[0];
  return first && /\p{L}/u.test(first) ? first.toLocaleUpperCase(language) : '#';
}
