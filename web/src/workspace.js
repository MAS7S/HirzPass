import { t } from './i18n.js';

export const browseSections = [
  ['password', 'browse.passwords', 'category-password', 'turquoise'],
  ['passkey', 'browse.passkeys', 'category-passkey', 'turquoise'],
  ['note', 'browse.notes', 'category-note', 'pink'],
  ['card', 'browse.cards', 'category-card', 'violet'],
  ['contact', 'browse.contacts', 'category-contact', 'orange'],
  ['document', 'browse.documents', 'category-document', 'green'],
  ['shared', 'browse.shared', 'category-shared', 'white'],
  ['folder', 'browse.folders', 'category-folder', 'white'],
  ['trash', 'browse.trash', 'category-trash', 'white'],
];

const DOCUMENT_ICONS = { id: 'form-id', passport: 'form-passport', license: 'form-license', contract: 'form-contract', other: 'form-document' };
export const documentIcon = kind => DOCUMENT_ICONS[kind] ?? DOCUMENT_ICONS.other;

/** The badge beside every item without a picture: its drawing and its color. A document has the drawing of its own type. */
export function badgeOf(kind, documentKind) {
  const [, , icon, tone] = browseSections.find(([name]) => name === kind) ?? browseSections[0];
  return { icon: `icon-${kind === 'document' ? documentIcon(documentKind) : icon}`, tone: `tone-${tone}` };
}

export function renderWorkspaceCards(region, entries) {
  region.replaceChildren(...entries.map(([label, icon, open, active, tone = 'turquoise', variant = '']) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = variant === 'tool' ? 'collection-card tool-card' : 'collection-card';
    if (open) card.onclick = open;
    else card.disabled = true;
    if (active !== undefined) card.setAttribute('aria-pressed', String(active));

    const glyph = document.createElement('span');
    glyph.className = variant === 'tool' ? 'tool-artwork' : `collection-icon tone-${tone}`;
    const symbol = document.createElement('i');
    symbol.className = `icon icon-${icon}`;
    symbol.setAttribute('aria-hidden', 'true');
    glyph.append(symbol);

    const title = document.createElement('span');
    title.className = 'collection-title';
    title.textContent = t(label);
    card.append(glyph, title);
    if (!open) {
      const soon = document.createElement('small');
      soon.textContent = t('tool.soon');
      card.append(soon);
    }
    return card;
  }));
}
