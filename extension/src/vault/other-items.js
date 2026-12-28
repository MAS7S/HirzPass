import { contactCountryOptions } from '../../../web/src/tools/contact-identity.js';
import { formatCardExpiry } from '../../../web/src/editor-card.js';
import { menuPlace } from '../../../web/src/wide-layout.js';
import { ITEM_FIELDS } from '../core/item-fields.js';

const HIDDEN = '••••••••';

/** The form and the details of a note, card, contact or document in the full page. */
export function createOtherItems({ $, t, language, folders, send, unlocked, toast, copy, closeAll, reload, showing }) {
  let draft; // { id, type } of the open form
  let saving = false;
  let turn = 0; // An answer that comes after the page was closed or locked is dropped.

  const node = (tag, className = '', text = '') => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  };
  const icon = (name) => {
    const element = node('span', `icon icon-${name}`);
    element.setAttribute('aria-hidden', 'true');
    return element;
  };
  const kindLabel = (value) => t(`editor.documentTitle.${value}`);
  const daysLabel = (value) => (Number(value) ? t('document.reminderDays', { count: Number(value).toLocaleString(language()) }) : t('document.reminderOff'));

  function eye(set) {
    const button = node('button', 'reveal-btn');
    button.type = 'button';
    const show = (on) => {
      button.replaceChildren(icon('eye-filled'));
      button.setAttribute('aria-pressed', String(on));
      button.title = t(on ? 'item.hide' : 'item.show');
      button.setAttribute('aria-label', button.title);
    };
    show(false);
    button.addEventListener('click', async () => {
      const on = button.getAttribute('aria-pressed') !== 'true';
      if (await set(on) !== false) show(on);
    });
    return button;
  }

  function addField({ name, label, required, secret, digits, max = 200, type = 'text', options }, value, choices) {
    const box = node('div', 'field');
    const input = document.createElement(name === 'notes' ? 'textarea' : choices ? 'select' : 'input');
    input.id = `other-${name}`;
    input.name = name;
    const caption = node('label', '', required ? t('item.required', { field: t(label) }) : t(label));
    caption.htmlFor = input.id;
    if (choices) {
      input.className = 'compact-select';
      input.append(...choices.map(([key, text]) => new Option(text, key)));
    } else {
      input.maxLength = Math.max(max, value.length);
      input.autocomplete = 'off';
      input.required = Boolean(required);
      if (name === 'notes') input.rows = 4;
      else input.type = secret ? 'password' : type;
      if (digits) input.inputMode = 'numeric';
      input.dir = digits || type === 'date' ? 'ltr' : 'auto';
    }
    input.value = value || (options ? options[0] : '');
    if (name === 'expiry') {
      input.placeholder = 'MM/YY';
      input.addEventListener('input', (event) => {
        if (input.selectionStart !== input.value.length) return;
        input.value = formatCardExpiry(input.value, { deleting: Boolean(event.inputType?.startsWith('delete')) });
      });
    }
    if (secret) {
      const row = node('div', 'input-with-action');
      row.append(input, eye((on) => { input.type = on ? 'text' : 'password'; }));
      box.append(caption, row);
    } else box.append(caption, input);
    $('other-fields').append(box);
  }

  const choicesOf = ({ name }, value) => ({
    documentKind: () => ITEM_FIELDS.document[0].options.map((kind) => [kind, kindLabel(kind)]),
    reminderDaysBefore: () => ITEM_FIELDS.document.at(-1).options.map((days) => [String(days), daysLabel(days)]),
    country: () => [['', t('contact.chooseCountry')], ...contactCountryOptions(language(), value)],
  })[name]?.();

  function heading(type, editing, kind) {
    if (type === 'contact' && !editing) return t('editor.addContact');
    if (type === 'note') return t(editing ? 'editor.editNote' : 'editor.addNote');
    const words = { card: t('add.card'), contact: t('full.catContacts'), document: kindLabel(kind) };
    return t(editing ? 'editor.editType' : 'editor.addType', { type: words[type] });
  }

  async function open(type, { id, kind, folderId = '' } = {}) {
    closeAll();
    const mine = ++turn;
    let item = { title: '', notes: '', folderId, fields: { documentKind: kind || 'other', reminderDaysBefore: '30' } };
    if (id) {
      const res = await send('hirz:getOtherItem', { id, secrets: true });
      if (mine !== turn || !unlocked()) return;
      if (!res?.ok || res.item.type !== type) return void toast(t(res?.errorKey || 'error.generic'));
      item = res.item;
    }
    draft = { id, type };
    $('other-heading').textContent = heading(type, Boolean(id), item.fields.documentKind);
    $('other-error').textContent = '';
    $('other-more').hidden = !item.more && type !== 'document';
    addField({ name: 'title', label: 'editor.titleLabel', required: true }, item.title);
    if (type === 'note') addField({ name: 'notes', label: 'add.note', max: 4096 }, item.notes);
    for (const field of ITEM_FIELDS[type]) {
      const value = item.fields[field.name] ?? '';
      // An older item may lack what a new one needs.
      addField({ ...field, required: field.required && !(id && !value) }, value, choicesOf(field, value));
    }
    addField({ name: 'folderId', label: 'item.folder' }, item.folderId, [['', t('item.noFolder')], ...folders().map((folder) => [folder.id, folder.title])]);
    if (type !== 'note') addField({ name: 'notes', label: 'editor.note', max: 4096 }, item.notes);
    if (type === 'document') $('other-documentKind').addEventListener('change', (event) => { $('other-heading').textContent = heading(type, Boolean(id), event.target.value); });
    $('other-drawer').hidden = false;
    $('other-form').scrollTop = 0;
    $('other-title').focus();
  }

  $('other-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || !draft) return;
    const missing = [...$('other-form').elements].find((input) => input.required && !input.value.trim());
    if (missing) {
      $('other-error').textContent = t('item.missing', { field: missing.closest('.field').querySelector('label').textContent.replace(/\*$/, '') });
      missing.focus();
      return;
    }
    const { title, notes, folderId, ...fields } = Object.fromEntries(new FormData($('other-form')));
    const mine = turn;
    saving = true;
    $('btn-other-save').disabled = true;
    try {
      const res = await send('hirz:saveOtherItem', { id: draft.id, type: draft.type, title, notes, folderId, fields });
      if (mine !== turn) return;
      if (!res?.ok) { $('other-error').textContent = t(res?.errorKey || 'error.generic'); return; }
      closeAll();
      toast(t(res.synced ? 'item.saved' : 'editor.savedOffline'));
      await reload();
    } finally {
      saving = false;
      $('btn-other-save').disabled = false;
    }
  });

  /** Adds the fields to the details. False when the page was closed meanwhile. */
  async function show(id) {
    const mine = turn;
    const res = await send('hirz:getOtherItem', { id });
    if (mine !== turn || !showing(id)) return false;
    if (!res?.ok) { toast(t(res?.errorKey || 'error.generic')); return false; }
    const { item } = res;
    const secret = async (name) => {
      const full = await send('hirz:getOtherItem', { id, secrets: true });
      if (mine !== turn || !showing(id)) return undefined;
      if (full?.ok) return full.item.fields[name];
      toast(t(full?.errorKey || 'error.generic'));
      return undefined;
    };
    for (const { name, label, digits } of ITEM_FIELDS[item.type]) {
      const hidden = item.hidden.includes(name);
      const value = item.fields[name];
      if (!hidden && !value) continue;
      if (name === 'reminderDaysBefore' && !item.fields.documentExpiry) continue;
      const shown = name === 'documentKind' ? kindLabel(value) : name === 'reminderDaysBefore' ? daysLabel(value)
        : name === 'country' ? contactCountryOptions(language(), value).find(([key]) => key === value)?.[1] ?? value : value;
      const row = node('div', 'detail-field'), words = node('div', 'detail-field-text'), actions = node('div', 'detail-field-actions');
      const text = node('bdi', `detail-value${hidden || digits ? ' detail-secret' : ''}`, hidden ? HIDDEN : shown);
      words.append(node('span', 'detail-label', t(label)), text);
      if (hidden) actions.append(eye(async (on) => {
        const next = on ? await secret(name) : HIDDEN;
        if (next === undefined) return false;
        text.textContent = next;
        return true;
      }));
      if (!['documentKind', 'reminderDaysBefore'].includes(name)) {
        const button = node('button', 'icon-btn icon-btn-sm');
        button.type = 'button';
        button.title = `${t('item.copy')}: ${t(label)}`;
        button.setAttribute('aria-label', button.title);
        button.append(icon('copy'));
        button.addEventListener('click', async () => {
          const next = hidden ? await secret(name) : shown;
          if (next !== undefined) void copy(next, true);
        });
        actions.append(button);
      }
      row.append(words, actions);
      $('detail-other').append(row);
    }
    if (item.more) $('detail-other').append(node('p', 'detail-field settings-muted', t('item.more')));
    return true;
  }

  /** The kinds of a document: above a card of the start page, and under a button. */
  function chooseDocument(anchor) {
    const menu = $('document-menu');
    menu.hidden = false;
    const { x, y } = menuPlace(anchor.getBoundingClientRect(), { width: menu.offsetWidth, height: menu.offsetHeight },
      { width: innerWidth, height: innerHeight }, anchor.matches('.start-card'));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.querySelector('button').focus();
  }

  function clear() {
    turn++;
    draft = undefined;
    $('other-fields').replaceChildren();
    $('detail-other').replaceChildren();
    $('other-error').textContent = '';
  }

  return { open, show, chooseDocument, clear };
}
