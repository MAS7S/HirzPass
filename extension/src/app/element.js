/** One element with its class, attributes and children. `word` is a text of the extension that follows the language. */
export function element(tag, { word, ...attributes } = {}, ...children) {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  if (word) made.dataset.word = word;
  made.append(...children);
  return made;
}
export const icon = name => element('span', { class: `icon ${name}`, 'aria-hidden': 'true' });
