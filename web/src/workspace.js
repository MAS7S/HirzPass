import { t } from './i18n.js';

export const browseSections = [
  ['password', 'browse.passwords', 'key', 'teal'],
  ['passkey', 'browse.passkeys', 'lock', 'teal'],
  ['note', 'browse.notes', 'note', 'lime'],
  ['card', 'browse.cards', 'card', 'lime'],
  ['contact', 'browse.contacts', 'users', 'lime'],
  ['document', 'browse.documents', 'note', 'lime'],
  [null, 'browse.shared', 'users', 'neutral'],
  ['folder', 'browse.folders', 'grid', 'neutral'],
  ['trash', 'browse.trash', 'trash', 'neutral'],
];

export function renderWorkspaceCards(region, entries) {
  region.replaceChildren(...entries.map(([label, icon, open, active, tone = 'teal']) => {
    const card = document.createElement(open ? 'button' : 'div');
    card.className = 'collection-card';
    if (open) {
      card.type = 'button';
      card.onclick = open;
      if (active !== undefined) card.setAttribute('aria-pressed', String(active));
    }
    const glyph = document.createElement('span');
    glyph.className = `collection-icon tone-${tone}`;
    const symbol = document.createElement('i');
    symbol.className = `icon icon-${icon}`;
    symbol.setAttribute('aria-hidden', 'true');
    glyph.append(symbol);
    const title = document.createElement('span');
    title.className = 'collection-title';
    title.textContent = t(label);
    card.append(glyph, title);
    if (!open) {
      const badge = document.createElement('small');
      badge.textContent = t('workspace.soon');
      card.append(badge);
    }
    return card;
  }));
}
