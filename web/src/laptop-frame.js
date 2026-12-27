// The header and the sidebar of a laptop page. app.js says what they show; wide-layout.js moves them into an open page.

/** Two letters for an account without a photo. */
export function initials(name) {
  const letters = Array.from(name.trim().split('@')[0].replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 2);
  return letters.length ? letters[0].toLocaleUpperCase() + (letters[1] ?? '').toLocaleLowerCase() : '';
}

/** How long ago something was used, in the words of the language: "2 days ago". */
export function timeAgo(time, language, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  const steps = [[60, 'minute', 1], [24 * 60, 'hour', 60], [30 * 24 * 60, 'day', 24 * 60], [365 * 24 * 60, 'month', 30 * 24 * 60], [Infinity, 'year', 365 * 24 * 60]];
  const [, unit, size] = steps.find(([end]) => minutes < end);
  return new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(-Math.floor(minutes / size), unit);
}

/** Marks the entry of the sidebar for the open page. */
export function markPage(frame, page) {
  for (const control of frame.querySelectorAll('[data-side]')) {
    if (control.dataset.side === page) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
}

/** The folders of the sidebar: one button that opens the folder, and one for its menu. */
export function renderFolders(list, folders, { open, menu, menuLabel }) {
  const { document } = list.ownerDocument.defaultView;
  // The list is drawn again after every change, and the keyboard must not lose its place.
  const focused = list.contains(document.activeElement) && document.activeElement;
  const key = focused && [focused.className, focused.closest('li').dataset.folder];
  list.replaceChildren(...folders.map(row => {
    const item = document.createElement('li');
    item.dataset.folder = row.id;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'laptop-link';
    main.dataset.side = `folder:${row.id}`;
    const icon = document.createElement('span');
    icon.className = 'icon icon-sidebar-folder';
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('bdi');
    name.textContent = row.info.title;
    main.append(icon, name);
    main.onclick = () => open(row);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'laptop-more';
    more.setAttribute('aria-label', `${menuLabel}: ${row.info.title}`);
    const dots = document.createElement('span');
    dots.className = 'icon icon-more';
    dots.setAttribute('aria-hidden', 'true');
    more.append(dots);
    more.onclick = () => menu(row);
    item.append(main, more);
    return item;
  }));
  if (key) [...list.children].find(item => item.dataset.folder === key[1])?.getElementsByClassName(key[0])[0]?.focus({ preventScroll: true });
}
