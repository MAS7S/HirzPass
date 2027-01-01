// The one Back for the web app, Android and Windows: the arrow on the page, the browser button,
// the Android button and gesture, Alt+Left and the mouse button all end in `back()` below.
//
// The pages behind the current one live only in memory. The browser history holds step numbers and
// nothing else, so no entry can bring back a page after the vault is locked.

const STEP = 'hirzStep';
// Browsers keep about 50 entries. Staying well below keeps every step reachable.
const MAX_PAGES = 30;
const GO_TIMEOUT = 1000;
// A busy browser can take a step later than that. Giving up too early makes it look like somebody pressed Back.
const SLOW_GO_TIMEOUT = 10_000;

const HOME = { tab: 'home', collection: '', folder: '', record: '', passwords: '', notifications: false, accounts: '', creating: false, choosing: false, code: false };
const ACCOUNTS_BEHIND = { switch: '', manage: 'switch', add: 'switch', password: 'add' };

function samePage(first, second) {
  return Object.keys(HOME).every(key => (first[key] || HOME[key]) === (second[key] || HOME[key]));
}

/** The page that Back opens when there is no previous page. Home has none. */
export function parentPage({ tab, collection = '', folder = '', record = '', passwords = '', notifications = false, accounts = '' }) {
  if (accounts) return { ...HOME, tab: 'profile', accounts: ACCOUNTS_BEHIND[accounts] };
  if (passwords && record) return { ...HOME, tab, collection, folder, record };
  if (passwords || record || notifications) return { ...HOME, tab, collection, folder };
  if (folder) return { ...HOME, tab: 'browse', collection: 'folder' };
  if (collection) return { ...HOME, tab: 'browse' };
  return tab === 'home' ? undefined : { ...HOME };
}

/** Send the back controls of every platform to one function. It returns whether there was a step to take. */
export function bindBackControls(back, root = window) {
  // MainActivity sends this for the Android button and gesture.
  root.addEventListener('hirz-android-back', () => { back(); });
  // On a Mac, Option+Left moves between words and the browser has its own shortcut.
  const mac = /^mac/i.test(root.navigator?.platform ?? '');
  root.addEventListener('keydown', event => {
    if (mac || event.key !== 'ArrowLeft' || !event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    if (event.repeat || back()) event.preventDefault();
  }, { capture: true });
  root.addEventListener('mouseup', event => {
    if (event.button === 3 && back()) event.preventDefault();
  }, { capture: true });
}

/**
 * `current()` describes the page on screen and `show(page)` opens one again, or returns false when it no
 * longer exists. `scrolled()` tells how far it is scrolled. `mode` is a state of the page that Back ends first:
 * `mode.on()` tells whether it is there and `mode.end()` ends it. Dialogs need no calls: opening or closing one is noticed here.
 */
export function createNavigation({ dialogs, current, show, dialogsChanged = () => {}, root = window,
  scrolled = () => root.scrollY, mode }) {
  const { history } = root;
  let pages = [];
  const order = [];
  const step = () => history.state?.[STEP];
  // A reload keeps the steps of the page before it. They lead nowhere now, so the first `align` removes them.
  let at = step() ?? 0;
  let queued = false, suspended = false, leaving, awaited, timer;
  const opened = () => dialogs.filter(dialog => dialog.open);
  // A page that was itself a dialog over another page takes two steps.
  const depth = () => pages.reduce((sum, page) => sum + (page.reopen ? 2 : 1), 0) + opened().length + (mode?.on() ? 1 : 0);
  const topDialog = () => order.findLast(dialog => dialog.open) ?? opened().at(-1);

  function settled() {
    clearTimeout(timer);
    awaited = undefined;
  }

  // Bring the browser history to the same number of steps as the app.
  function align() {
    queued = false;
    if (suspended || awaited !== undefined) return;
    const target = leaving ? 0 : depth();
    while (at < target) {
      try { history.pushState({ [STEP]: at + 1 }, ''); } catch { return; }
      if (step() !== at + 1) return; // The browser limits how often a page may do this.
      at++;
    }
    if (at > target) {
      awaited = target;
      timer = setTimeout(() => {
        // The entries are gone, for example trimmed by the browser: number this one again.
        if (step() !== awaited) history.replaceState({ [STEP]: awaited }, '');
        at = awaited;
        settled();
        align();
      }, leaving ? GO_TIMEOUT : SLOW_GO_TIMEOUT); // Opening another document does not wait that long.
      history.go(target - at);
    } else if (leaving) {
      const open = leaving;
      leaving = undefined;
      suspended = true;
      open();
    }
  }

  function changed() {
    if (queued) return;
    queued = true;
    queueMicrotask(align);
  }

  function closeDialog(dialog) {
    // Both ask the dialog first, so one that is busy saving stays open.
    if (dialog.requestClose) dialog.requestClose();
    else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  }

  /** Return to the previous page, whatever dialog is open. */
  function previous() {
    changed();
    while (pages.length) {
      const page = pages.pop();
      if (!page.reopen && samePage(page, current())) continue;
      if (show(page)) return true;
    }
    return false;
  }

  function back() {
    const dialog = topDialog();
    if (!dialog && mode?.on()) {
      mode.end();
      changed();
      return true;
    }
    if (!dialog) return previous();
    closeDialog(dialog);
    changed();
    return true;
  }

  root.addEventListener('popstate', () => {
    // A link to a part of this page adds an entry without a number.
    if (!Number.isInteger(step())) return history.replaceState({ [STEP]: at }, '');
    const expected = awaited;
    settled();
    at = step();
    if (at !== expected) {
      for (let before = depth(); before > at; before = depth()) {
        back();
        if (depth() >= before) break;
      }
    }
    // Also undoes Forward: a page that was left is not kept.
    changed();
  });
  // Moving through the history while the page is being left could cancel that navigation.
  root.addEventListener('pagehide', () => { suspended = true; }, { capture: true });
  root.addEventListener('pageshow', () => { suspended = false; changed(); });

  const observer = new root.MutationObserver(records => {
    for (const { target } of records) {
      const index = order.indexOf(target);
      if (index !== -1) order.splice(index, 1);
      if (target.open) order.push(target);
    }
    dialogsChanged(topDialog());
    changed();
  });
  for (const dialog of dialogs) observer.observe(dialog, { attributes: true, attributeFilter: ['open'] });

  // The app puts pages back itself, because their content is drawn after the browser would scroll.
  history.scrollRestoration = 'manual';
  if (!Number.isInteger(step())) history.replaceState({ [STEP]: at }, '');
  bindBackControls(back, root);
  changed();

  return {
    back,
    previous,
    topDialog,
    /** Call after `mode` began or ended. */
    modeChanged: changed,
    /** Call before another page opens. `reopen` shows the dialog that this page was opened from. */
    visit(next, reopen) {
      const page = current();
      if (!reopen && samePage(page, next)) return;
      pages.push({ ...page, scroll: scrolled(), ...(reopen && { reopen }) });
      if (pages.length > MAX_PAGES) pages.splice(1, 1);
      changed();
    },
    /** Begin at a page. Its parents stand in for the pages before it. */
    start(page = HOME) {
      pages = [];
      for (let parent = parentPage(page); parent; parent = parentPage(parent)) pages.unshift(parent);
      changed();
    },
    clear() {
      pages = [];
      changed();
    },
    /** Open another document, once the history holds none of the app's steps. */
    leave(open) {
      leaving = open;
      changed();
    },
  };
}
