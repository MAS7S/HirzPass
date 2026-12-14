import { MAX_CUSTOM_FIELDS, MAX_CUSTOM_FIELD_VALUE } from './item-types.js';
import { normalizeReminderDate } from './storage/document-reminders.js';

const dateKey = date => date.toISOString().slice(0, 10);
const utcDate = value => new Date(`${value}T00:00:00Z`);
const monthStart = date => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));

export function createEditorExtras({ el, node, button, t, language }) {
  const fields = el('editor-custom-fields');
  const add = el('editor-add-field');
  const types = el('custom-field-types');
  const menu = el('custom-field-menu');
  const naming = el('custom-field-name');
  const form = el('custom-field-form');
  const name = form.elements.label;
  const fieldValue = form.elements.value;
  const visibility = form.elements.secret;
  fieldValue.maxLength = MAX_CUSTOM_FIELD_VALUE;
  const save = el('custom-field-save');
  let activeField;
  let nextType;
  let nextFieldId = 0;

  function iconButton(label, icon, handler) {
    const control = button('', handler, 'field-icon-button');
    control.setAttribute('aria-label', label);
    control.append(node('span', '', `icon ${icon}`));
    control.firstChild.setAttribute('aria-hidden', 'true');
    return control;
  }

  function setFieldType(row, type) {
    const input = row.querySelector('input');
    const eye = row.querySelector('.custom-field-eye');
    row.dataset.type = type;
    input.type = type === 'hidden' ? 'password' : type;
    eye.hidden = type !== 'hidden';
    eye.setAttribute('aria-label', t('action.show'));
    eye.setAttribute('aria-pressed', 'false');
  }

  function addRow({ label, value, type }) {
    if (fields.childElementCount >= MAX_CUSTOM_FIELDS) return;
    const row = node('div', '', 'editor-custom-row');
    const input = node('input');
    input.name = 'customValue';
    input.autocomplete = 'off';
    input.maxLength = MAX_CUSTOM_FIELD_VALUE;
    input.placeholder = ' ';
    input.dir = 'auto';
    input.readOnly = true;
    input.tabIndex = -1;
    const caption = node('span', label, 'custom-field-caption');
    caption.dir = 'auto';
    caption.id = 'custom-field-caption-' + ++nextFieldId;
    input.setAttribute('aria-labelledby', caption.id);
    const wrapper = node('div', '', 'custom-field-value');
    wrapper.append(input, caption);
    const eye = iconButton(t('action.show'), 'field-eye-icon', () => {
      const revealed = input.type === 'password';
      input.type = revealed ? 'text' : 'password';
      eye.setAttribute('aria-pressed', String(revealed));
      eye.setAttribute('aria-label', t(revealed ? 'action.hide' : 'action.show'));
    });
    eye.classList.add('custom-field-eye');
    const more = iconButton(t('editor.customOptions'), 'icon-more', () => {
      activeField = row;
      el('custom-field-menu-title').textContent = caption.textContent;
      menu.showModal();
    });
    more.classList.add('custom-field-more');
    more.setAttribute('aria-haspopup', 'dialog');
    row.append(wrapper, eye, more);
    setFieldType(row, type);
    input.value = value;
    fields.append(row);
    add.disabled = fields.childElementCount >= MAX_CUSTOM_FIELDS;
  }

  function openName(type, row) {
    nextType = type;
    activeField = row;
    const canChangeVisibility = row && type !== 'date';
    el('custom-field-hidden-option').hidden = !canChangeVisibility;
    visibility.checked = type === 'hidden';
    el('custom-field-value-option').hidden = !row;
    fieldValue.disabled = !row;
    fieldValue.type = type === 'hidden' ? 'password' : type;
    fieldValue.value = row?.querySelector('input').value ?? '';
    name.value = row?.querySelector('.custom-field-caption').textContent ?? '';
    save.disabled = !name.value.trim();
    naming.showModal();
    name.focus();
  }

  add.onclick = () => types.showModal();
  for (const choice of types.querySelectorAll('[data-custom-type]')) {
    choice.onclick = () => {
      types.close();
      openName(choice.dataset.customType);
    };
  }
  name.oninput = () => { save.disabled = !name.value.trim(); };
  visibility.onchange = () => { fieldValue.type = visibility.checked ? 'password' : 'text'; };
  naming.addEventListener('close', () => {
    if (!naming.open) fieldValue.value = '';
  });
  form.onsubmit = event => {
    event.preventDefault();
    const label = name.value.trim();
    if (!label) return;
    const row = activeField;
    const type = row && nextType !== 'date' ? (visibility.checked ? 'hidden' : 'text') : nextType;
    const value = fieldValue.value;
    document.activeElement?.blur();
    naming.close();
    if (row) {
      row.querySelector('.custom-field-caption').textContent = label;
      setFieldType(row, type);
      row.querySelector('input').value = value;
      row.querySelector('.custom-field-more').focus();
    } else {
      add.focus({ preventScroll: true });
      addRow({ label, value: '', type });
    }
  };
  el('custom-field-rename').onclick = () => {
    const row = activeField;
    menu.close();
    if (row?.isConnected) openName(row.dataset.type, row);
  };
  el('custom-field-delete').onclick = () => {
    activeField?.remove();
    activeField = undefined;
    menu.close();
    add.disabled = false;
    add.focus();
  };

  const calendar = el('reminder-calendar');
  const previous = el('calendar-prev');
  const next = el('calendar-next');
  const days = el('calendar-days');
  const summary = el('editor-reminder-summary');
  const clearDate = el('editor-clear-reminder');
  let reminderDate = '';
  let selected;
  let month;
  let today;

  function format(date, options) {
    return new Intl.DateTimeFormat(language(), { ...options, calendar: 'gregory', timeZone: 'UTC' }).format(date);
  }

  function renderReminder() {
    clearDate.hidden = summary.hidden = !reminderDate;
    summary.textContent = reminderDate ? format(utcDate(reminderDate), { dateStyle: 'medium' }) : '';
  }

  function renderCalendar(focusDay) {
    const selection = utcDate(selected);
    el('calendar-year').textContent = format(selection, { year: 'numeric' });
    el('reminder-calendar-title').textContent = format(selection, { weekday: 'short', month: 'short', day: 'numeric' });
    el('calendar-month').textContent = format(month, { month: 'long', year: 'numeric' });
    previous.disabled = month <= monthStart(utcDate(today));
    const year = month.getUTCFullYear();
    const monthIndex = month.getUTCMonth();
    next.disabled = year >= 9999 && monthIndex === 11;
    const offset = month.getUTCDay();
    const count = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    const slots = Array.from({ length: offset }, () => node('span'));
    let focus;
    for (let day = 1; day <= count; day++) {
      const date = new Date(Date.UTC(year, monthIndex, day));
      const key = dateKey(date);
      const control = button(format(date, { day: 'numeric' }), () => {
        selected = key;
        renderCalendar(key);
      }, 'calendar-day');
      control.disabled = key < today;
      control.setAttribute('aria-label', format(date, { dateStyle: 'full' }));
      control.setAttribute('aria-pressed', String(key === selected));
      if (key === today) control.setAttribute('aria-current', 'date');
      if (key === focusDay) focus = control;
      slots.push(control);
    }
    days.replaceChildren(...slots);
    if (calendar.open) focus?.focus();
  }

  el('editor-set-reminder').onclick = () => {
    const now = new Date();
    today = dateKey(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
    selected = reminderDate >= today ? reminderDate : today;
    month = monthStart(utcDate(selected));
    el('calendar-weekdays').replaceChildren(...Array.from({ length: 7 }, (_, index) =>
      node('span', format(new Date(Date.UTC(2024, 0, 7 + index)), { weekday: 'narrow' }))));
    renderCalendar();
    calendar.showModal();
    days.querySelector('[aria-pressed=true]')?.focus();
  };
  function shiftMonth(delta) {
    month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + delta, 1));
    renderCalendar();
    if (previous.disabled) next.focus();
    else if (next.disabled) previous.focus();
  }
  previous.onclick = () => shiftMonth(-1);
  next.onclick = () => shiftMonth(1);
  el('calendar-confirm').onclick = () => {
    reminderDate = selected;
    renderReminder();
    calendar.close();
  };
  clearDate.onclick = () => {
    reminderDate = '';
    renderReminder();
    el('editor-set-reminder').focus();
  };

  function load(account) {
    activeField = undefined;
    fieldValue.value = '';
    fields.replaceChildren();
    add.disabled = false;
    for (const field of (account?.customFields ?? []).slice(0, MAX_CUSTOM_FIELDS)) {
      addRow({ label: field.label, value: field.value,
        type: field.secret ? 'hidden' : field.type === 'date' ? 'date' : 'text' });
    }
    reminderDate = normalizeReminderDate(account?.reminderDate);
    renderReminder();
  }

  return {
    load,
    clear: () => load(),
    get reminderDate() { return reminderDate; },
    readFields: () => [...fields.children].map(row => ({
      label: row.querySelector('.custom-field-caption').textContent,
      value: row.querySelector('input').value,
      secret: row.dataset.type === 'hidden',
      ...(row.dataset.type === 'date' && { type: 'date' }),
    })),
  };
}
