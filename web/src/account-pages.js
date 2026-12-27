// Draws the pages for several accounts: Switch account, Manage accounts and Add account, and the sheet of one
// account. What the buttons do stays in app.js, next to the vault and the sign-in session.

const TONES = 6;

/** The same color for an account every time. */
function tone(uid) {
  let sum = 0;
  for (const letter of uid) sum = (sum * 31 + letter.codePointAt(0)) % 9973;
  return sum % TONES;
}

export function createAccountPages({ el, node, t, loadPhoto, open }) {
  function icon(name) {
    const result = node('span', '', `icon icon-symbol-${name}`);
    result.setAttribute('aria-hidden', 'true');
    return result;
  }

  function face({ uid, email, out }) {
    const result = node('span', [...email][0].toUpperCase(), `account-face tone-${tone(uid)}`);
    result.setAttribute('aria-hidden', 'true');
    // Like the lock screen, this shows no photo of an account that is logged out.
    if (!out) void loadPhoto(uid).then(photo => {
      if (!photo?.startsWith('data:image/')) return;
      const image = new Image();
      image.alt = '';
      image.src = photo;
      result.replaceChildren(image);
    }).catch(() => {});
    return result;
  }

  function name({ email, out }) {
    const result = node('span', '', 'account-name');
    const address = node('bdi', email);
    result.append(address);
    if (out) result.append(node('small', t('accounts.loggedOut')));
    return result;
  }

  return {
    render({ page, accounts, currentUid, canGoBack, title, wide }) {
      const listed = page === 'switch' || page === 'manage';
      const managing = page === 'manage';
      el('accounts-title').textContent = t(title);
      el('accounts-back').hidden = (managing && !wide) || !canGoBack;
      el('accounts-listed').hidden = !listed;
      el('account-add-page').hidden = listed;
      el('accounts-help').hidden = !managing;
      el('accounts-actions').hidden = managing;
      el('accounts-done').hidden = !managing;
      if (!listed) return;
      el('accounts-list').replaceChildren(...accounts.map(account => {
        const row = node('li');
        const current = account.uid === currentUid && !account.out;
        if (managing) {
          const more = node('button', '', 'account-more');
          more.type = 'button';
          more.setAttribute('aria-haspopup', 'dialog');
          more.setAttribute('aria-label', t('vault.options', { name: account.email }));
          more.append(icon('more-horiz'));
          more.onclick = () => open.sheet(account.uid);
          const line = node('div', '', 'account-row');
          line.append(face(account), name(account), more);
          row.append(line);
        } else {
          const choose = node('button', '', 'account-row');
          choose.type = 'button';
          choose.append(face(account), name(account));
          if (current) {
            choose.setAttribute('aria-current', 'true');
            choose.append(icon('check-circle'));
          }
          choose.onclick = () => open.account(account.uid);
          row.append(choose);
        }
        return row;
      }));
    },
    renderSheet(account) {
      el('account-sheet-name').replaceChildren(face(account), name(account));
      el('account-log-out').hidden = Boolean(account.out);
    },
  };
}
