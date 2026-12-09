export const contactFields = {
  fullName: 'contact.name',
  email: 'sync.email',
  phone: 'contact.phone',
  street: 'contact.street',
  unit: 'contact.unit',
  city: 'contact.city',
  region: 'contact.region',
  postal: 'card.postal',
  country: 'contact.country',
};

export const documentFields = {
  documentNumber: 'document.number',
  issuingAuthority: 'document.issuer',
  documentIssueDate: 'document.issueDate',
  documentExpiry: 'card.expiry',
};

export const documentTypes = ['id', 'license', 'passport', 'contract', 'other'];

export const REMINDER_DAYS_OPTIONS = [0, 7, 30, 60, 90];
export const MAX_CUSTOM_FIELDS = 16;
export const MAX_CUSTOM_FIELD_LABEL = 80;
export const MAX_CUSTOM_FIELD_VALUE = 512;
