import { t } from './i18n.js';

export const browseSections = [
  ['password', 'browse.passwords', 'browse-keyhole', 'turquoise'],
  ['passkey', 'browse.passkeys', 'browse-passkey', 'turquoise'],
  ['note', 'browse.notes', 'browse-signature', 'lime'],
  ['card', 'browse.cards', 'browse-card', 'lime'],
  ['contact', 'browse.contacts', 'browse-contact-book', 'lime'],
  ['document', 'browse.documents', 'browse-id-card', 'lime'],
  ['shared', 'browse.shared', 'browse-shared', 'white'],
  ['folder', 'browse.folders', 'browse-folder', 'white'],
  ['trash', 'browse.trash', 'browse-trash', 'white'],
];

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
