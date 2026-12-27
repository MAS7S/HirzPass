// The layout of a laptop: the Windows app and a wide window of the web app. `data-wide` on the page turns on the
// rules at the end of style.css. Android and narrow windows never get it.

const WIDE = '(min-width: 900px)';
// Pages that keep the header and the sidebar. A page with a form to fill is a box over the app, so a click never drops what was typed.
const BAR_PAGES = '#security-settings, .feature-settings-dialog, #password-health, #breach-scanner, #tool-old-emails, #tool-generator, #generator-history, #item-view.form-page';
const MENUS = '.action-sheet, .field-sheet';
const EDGE = 8, GAP = 6;

/** Where a menu goes: under its button or above it, level with the side nearest to the edge, and always inside the window. */
export function menuPlace(anchor, menu, room) {
  const inside = (value, size, whole) => Math.max(EDGE, Math.min(value, whole - size - EDGE));
  if (!anchor) return { x: inside((room.width - menu.width) / 2, menu.width, room.width), y: inside((room.height - menu.height) / 2, menu.height, room.height) };
  const below = anchor.bottom + GAP, above = anchor.top - GAP - menu.height;
  const y = below + menu.height > room.height - EDGE && above >= EDGE ? above : below;
  return {
    x: inside(anchor.left + anchor.right < room.width ? anchor.left : anchor.right - menu.width, menu.width, room.width),
    y: inside(y, menu.height, room.height),
  };
}

/** Turn `data-wide` on and off with the width of the window. The sign-in page has only this part. */
export function followWide(allowed, changed, root = window) {
  const query = root.matchMedia(WIDE);
  const apply = () => {
    const wide = allowed && query.matches;
    root.document.documentElement.toggleAttribute('data-wide', wide);
    changed(wide);
  };
  query.addEventListener('change', apply);
  apply();
}

/** The main button of an unlock page stands under its last field on a wide page, and else at the end of the page. */
export function placeSubmit(button, field, end, wide) {
  const focused = button.ownerDocument.activeElement === button;
  if (wide) field.after(button);
  else end.append(button);
  if (focused) button.focus({ preventScroll: true });
}

/** The height at which the rows of the shorter column are as tall as they may get. Both columns end there. */
export const columnHeight = columns => `min(${columns.map(groups =>
  `${groups.reduce((sum, rows) => sum + rows, 0)} * var(--wide-row-most) + ${groups.length - 1} * var(--wide-gap)`).join(', ')})`;

export function createWideLayout({ allowed, dialogs, bar, changed = () => {}, root = window }) {
  const { document } = root;
  const page = document.documentElement;
  const query = root.matchMedia(WIDE);
  const shell = bar.parentElement;
  const menus = dialogs.filter(dialog => dialog.matches(MENUS) || dialog.id === 'item-view');
  let opener, openerBox, top;
  const wide = () => allowed && query.matches;
  const isMenu = dialog => Boolean(dialog?.matches(MENUS));

  // A menu opened from another menu stays at the button that opened the first one.
  root.addEventListener('click', event => {
    const control = event.target.closest?.('button, [role="button"], summary');
    if (!control || isMenu(control.closest('dialog'))) return;
    opener = control;
    openerBox = control.getBoundingClientRect();
  }, { capture: true });

  function placeMenu(dialog) {
    if (opener?.isConnected && opener.getClientRects().length) openerBox = opener.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = dialog;
    const { x, y } = menuPlace(openerBox, { width, height }, { width: root.innerWidth, height: root.innerHeight });
    dialog.style.setProperty('--menu-x', `${x}px`);
    dialog.style.setProperty('--menu-y', `${y}px`);
  }

  const placeMenus = () => {
    if (wide()) for (const dialog of menus) if (dialog.open && isMenu(dialog)) placeMenu(dialog);
  };

  // An open dialog holds the page behind it, so the header and the sidebar work only inside the dialog.
  function placeBar() {
    const host = wide() && top?.matches(BAR_PAGES) ? top : wide() && top?.open && bar.parentElement.open ? undefined : shell;
    if (!host || bar.parentElement === host) return;
    const focused = bar.contains(document.activeElement) && document.activeElement;
    if (host === shell) shell.prepend(bar);
    else host.append(bar);
    if (focused) focused.focus({ preventScroll: true });
  }

  // Settings fill the window. Which rows there are differs per platform, and some come and go.
  function countRows() {
    const columns = [...document.querySelectorAll('.settings-column')];
    const counts = columns.map(column => [...column.children].map(group => {
      const rows = [...group.children].filter(row => !row.hidden && !row.matches('p, small')).length;
      group.style.setProperty('--rows', rows);
      return rows;
    }).filter(Boolean));
    if (counts.length) columns[0].parentElement.style.setProperty('--wide-most', columnHeight(counts));
  }
  const rows = new root.MutationObserver(countRows);
  for (const column of document.querySelectorAll('.settings-column')) rows.observe(column, { subtree: true, childList: true, attributeFilter: ['hidden'] });

  function apply() {
    page.toggleAttribute('data-wide', wide());
    placeBar();
    changed(wide());
    countRows();
    placeMenus();
  }

  const sizes = new root.ResizeObserver(placeMenus);
  for (const dialog of menus) {
    sizes.observe(dialog);
    const outside = ({ target, clientX, clientY }) => {
      const box = dialog.getBoundingClientRect();
      return target === dialog && (clientX < box.left || clientX > box.right || clientY < box.top || clientY > box.bottom);
    };
    let pressed = false;
    dialog.addEventListener('pointerdown', event => { pressed = outside(event); });
    dialog.addEventListener('click', event => {
      if (pressed && wide() && isMenu(dialog) && outside(event)) dialog.close();
      pressed = false;
    });
  }
  root.addEventListener('resize', placeMenus);
  query.addEventListener('change', apply);

  return {
    wide,
    apply,
    dialogsChanged(dialog) {
      top = dialog;
      placeBar();
      placeMenus();
    },
    /** Close every page that lies over the tabs. One that is busy stays, and then this returns false. */
    closePages() {
      for (let open = top; open?.open; open = dialogs.findLast(dialog => dialog.open)) {
        if (open.requestClose) open.requestClose();
        else open.close();
        if (open.open) return false;
      }
      return true;
    },
  };
}
