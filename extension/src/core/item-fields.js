import { contactFields, documentTypes, REMINDER_DAYS_OPTIONS } from '../../../web/src/item-types.js';
import { normalizeReminderDays } from '../../../web/src/storage/document-reminders.js';

/** What the extension shows and saves of an item that is not a password. The names are those of the app's own records. */
export const ITEM_FIELDS = {
  note: [],
  card: [
    { name: 'cardholder', label: 'card.holder' },
    { name: 'cardNumber', label: 'card.number', secret: true, required: true, digits: true, max: 26 },
    { name: 'expiry', label: 'card.expiry', digits: true, max: 5 },
    { name: 'cardCode', label: 'card.code', secret: true, digits: true, max: 4 },
    { name: 'cardPin', label: 'card.pin', secret: true, digits: true, max: 12 },
    { name: 'cardPostal', label: 'contact.postal', max: 20 },
  ],
  contact: Object.keys(contactFields).map(name => ({
    name, label: name === 'fullName' ? 'contact.name' : `contact.${name}`, required: name === 'fullName',
    ...(name === 'email' && { type: 'email' }), ...(name === 'phone' && { type: 'tel' }),
  })),
  document: [
    { name: 'documentKind', label: 'document.choose', options: documentTypes },
    { name: 'documentNumber', label: 'document.number', secret: true },
    { name: 'issuingAuthority', label: 'document.issuer' },
    { name: 'documentIssueDate', label: 'document.issueDate', type: 'date' },
    { name: 'documentExpiry', label: 'card.expiry', type: 'date' },
    { name: 'reminderDaysBefore', label: 'document.reminder', options: REMINDER_DAYS_OPTIONS },
  ],
};

const MAX_TITLE = 200, MAX_NOTES = 4096, MAX_VALUE = 200;
const text = value => (typeof value === 'string' ? value : '');

/** The fields of a stored item for the pages of the extension. Without `secrets` the hidden ones are only named. */
export function readItemFields(item, { secrets = false } = {}) {
  const fields = {}, hidden = [];
  for (const { name, secret } of ITEM_FIELDS[item.type]) {
    if (name === 'reminderDaysBefore') fields[name] = String(normalizeReminderDays(item[name]));
    else if (secret && !secrets) { if (text(item[name])) hidden.push(name); }
    else fields[name] = text(item[name]);
  }
  return {
    type: item.type, title: item.title, notes: text(item.notes), folderId: text(item.folderId), fields, hidden,
    more: Boolean(item.attachments?.length || item.customFields?.length),
  };
}

/**
 * The next record of a new or changed item, or nothing when the input is not valid.
 * What the extension does not show, like files, own fields and sharing, stays as it was.
 */
export function buildItem({ type, title, notes, folderId, fields }, previous, now) {
  if (!Object.hasOwn(ITEM_FIELDS, type)) return null;
  const name = text(title).trim();
  if (!name || name.length > MAX_TITLE || text(notes).length > MAX_NOTES) return null;
  const values = {};
  for (const field of ITEM_FIELDS[type]) {
    const value = text(fields?.[field.name]);
    if (field.name === 'reminderDaysBefore') values[field.name] = normalizeReminderDays(value === '' ? undefined : value);
    else if (field.options) values[field.name] = field.options.includes(value) ? value : field.options[0];
    // An older item may be longer or without a field that is needed now. It can still be changed.
    else if (value !== text(previous?.[field.name]) && value.length > (field.max ?? MAX_VALUE)) return null;
    else if (field.required && !value.trim() && !(previous && !text(previous[field.name]).trim())) return null;
    else values[field.name] = value;
  }
  return {
    favorite: false, trashed: false, categories: [], customFields: [], attachments: [], sharedWith: [],
    ...(type === 'document' && { reminderDate: '' }),
    ...previous,
    ...values, type, title: name, notes: text(notes), folderId: text(folderId), modifiedAt: now,
  };
}
