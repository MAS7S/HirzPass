import { translate } from '../popup/i18n.js';
import { generationFields, setNativeInputValue } from './detector.js';

export function createGenerator({ anchor, lang, generatePassword, canUse, close, position, isCurrent }) {
  const t = key => translate(lang, 'generator.' + key);
  const owner = anchor.form;
  const card = document.createElement('div');
  card.className = 'hirz-generator';
  const output = document.createElement('output');
  output.dir = 'ltr';
  output.setAttribute('aria-label', t('title'));
  const lengthLabel = document.createElement('label');
  const caption = document.createElement('span');
  const length = document.createElement('input');
  length.type = 'range';
  length.min = '8';
  length.max = '64';
  length.value = '20';
  lengthLabel.append(caption, length);
  const options = document.createElement('div');
  options.className = 'hirz-options';
  const toggles = new Map();
  for (const key of ['uppercase', 'lowercase', 'digits', 'symbols']) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    toggles.set(key, input);
    label.append(input, document.createTextNode(t(key)));
    options.appendChild(label);
    input.addEventListener('change', () => {
      if (![...toggles.values()].some(toggle => toggle.checked)) {
        input.checked = true;
        return;
      }
      void refresh();
    });
  }

  function button(key) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = t(key);
    return element;
  }
  const regenerate = button('regenerate');
  const copy = button('copy');
  const use = button('use');
  use.className = 'hirz-dd-submit';
  const actions = document.createElement('div');
  actions.className = 'hirz-options';
  actions.append(regenerate, copy);
  card.append(output, lengthLabel, options, actions, use);

  let revision = 0;
  async function refresh() {
    const request = ++revision;
    caption.textContent = t('length') + ' ' + length.value;
    output.textContent = '…';
    copy.textContent = t('copy');
    copy.disabled = use.disabled = true;
    const settings = { length: Number(length.value) };
    for (const [key, input] of toggles) settings[key] = input.checked;
    const result = await generatePassword(settings);
    if (request !== revision || !isCurrent(card)) return;
    if (result?.ok && result.password) {
      output.textContent = result.password;
      copy.disabled = use.disabled = false;
    } else {
      output.textContent = result?.invalidated ? translate(lang, 'content.contextInvalid') : t('failed');
    }
    position();
  }
  length.addEventListener('input', refresh);
  regenerate.addEventListener('click', refresh);
  copy.addEventListener('click', async () => {
    if (copy.disabled || !isCurrent(card)) return;
    const request = revision;
    try {
      if (!await canUse() || !isCurrent(card) || revision !== request) return;
      await navigator.clipboard.writeText(output.textContent);
      if (revision === request) copy.textContent = translate(lang, 'vault.copied');
    } catch {
      if (revision === request) copy.textContent = translate(lang, 'error.copy');
    }
  });
  use.addEventListener('click', async () => {
    const request = revision;
    if (use.disabled || !isCurrent(card) || !await canUse() || !isCurrent(card) ||
        revision !== request || owner !== anchor.form) return;
    const password = output.textContent;
    const fields = generationFields(anchor);
    close();
    for (const field of fields) {
      if (field.isConnected && generationFields(anchor).includes(field)) setNativeInputValue(field, password);
    }
  });
  void refresh();
  return card;
}
