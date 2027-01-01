import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bindBackControls, createNavigation, parentPage } from '../web/src/navigation.js';

// Several history moves can follow each other, and one timer tick on Windows takes about 16 ms.
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

// A window with a browser history that moves later than it is asked to, as real ones do.
// `delays` holds how long the next moves take, and `fixed` lets a move end at the entry that it was asked for, whatever came since.
function fakeWindow({ entries = [null], platform = 'Win32', delays = [], fixed = false } = {}) {
  const root = new EventTarget();
  let index = entries.length - 1;
  const go = delta => {
    const asked = index + delta;
    setTimeout(() => {
      const next = fixed ? asked : index + delta;
      if (!entries[next] && entries[next] !== null) return;
      index = next;
      root.dispatchEvent(new Event('popstate'));
    }, delays.shift() ?? 1);
  };
  const observers = [];
  Object.assign(root, {
    navigator: { platform }, scrollY: 0,
    history: {
      get state() { return entries[index]; },
      pushState(state) { entries.splice(++index, Infinity, state); },
      replaceState(state) { entries[index] = state; },
      go,
    },
    MutationObserver: class {
      constructor(notify) { observers.push(notify); }
      observe() {}
    },
  });
  const dialog = (refuse = () => false) => {
    const item = {
      open: false,
      set(open) { item.open = open; queueMicrotask(() => observers.forEach(notify => notify([{ target: item }]))); },
      requestClose() { if (!refuse()) item.set(false); },
    };
    return item;
  };
  return { root, dialog, entries, press: go, step: () => index };
}

function app({ dialogs = [], missing = new Set(), ...options } = {}) {
  const browser = fakeWindow(options);
  let page = { tab: 'home' };
  const shown = [];
  const boxes = dialogs.map(browser.dialog);
  const navigation = createNavigation({
    dialogs: boxes, root: browser.root,
    current: () => page,
    show(next) {
      if (missing.has(next.folder)) return false;
      page = next;
      browser.root.scrollY = next.scroll ?? 0;
      shown.push(next);
      next.reopen?.();
      return true;
    },
  });
  navigation.start();
  const open = (next, reopen) => { navigation.visit(next, reopen); page = next; browser.root.scrollY = 0; };
  return { ...browser, navigation, boxes, shown, open, page: () => page, name: () => page.folder || page.collection || page.tab };
}

test('Back returns through the pages in reverse order, at the same scroll position', async () => {
  const { navigation, open, root, page, name, step } = app();
  root.scrollY = 70;
  open({ tab: 'profile' });
  root.scrollY = 30;
  open({ tab: 'browse', collection: 'note' });
  await settle();
  assert.equal(step(), 2);
  assert.equal(navigation.back(), true);
  assert.equal(name(), 'profile');
  assert.equal(page().scroll, 30);
  navigation.back();
  assert.equal(name(), 'home');
  assert.equal(page().scroll, 70);
  assert.equal(navigation.back(), false, 'Home has nothing behind it');
  await settle();
  assert.equal(step(), 0);
});

test('the browser button, Alt+Left, the mouse button and Android take the same steps', async () => {
  const controls = {
    browser: ({ press }) => press(-1),
    android: ({ root }) => root.dispatchEvent(new Event('hirz-android-back')),
    altLeft: ({ root }) => root.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowLeft', altKey: true })),
    mouse: ({ root }) => root.dispatchEvent(Object.assign(new Event('mouseup', { cancelable: true }), { button: 3 })),
  };
  for (const [control, press] of Object.entries(controls)) {
    const view = app({ dialogs: [undefined, undefined] });
    view.open({ tab: 'profile' });
    view.boxes[0].set(true);
    await settle();
    view.boxes[1].set(true);
    await settle();
    assert.equal(view.step(), 3, control);
    const seen = [];
    for (let count = 0; count < 3; count++) {
      press(view);
      await settle();
      seen.push([view.name(), ...view.boxes.map(box => box.open), view.step()]);
    }
    assert.deepEqual(seen, [['profile', true, false, 2], ['profile', false, false, 1], ['home', false, false, 0]], control);
  }
});

test('on Home the browser keeps its own Back, and Mac keeps Option+Left', async () => {
  const back = () => Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowLeft', altKey: true });
  const home = app();
  await settle();
  const event = back();
  home.root.dispatchEvent(event);
  assert.equal(event.defaultPrevented, false);
  const mac = fakeWindow({ platform: 'MacIntel' });
  bindBackControls(() => assert.fail('Option+Left moves the cursor'), mac.root);
  mac.root.dispatchEvent(back());
});

test('a menu that opens another window leaves one step, not two', async () => {
  const { boxes, step, press, entries } = app({ dialogs: [undefined, undefined] });
  boxes[0].set(true);
  await settle();
  boxes[0].set(false);
  boxes[1].set(true);
  await settle();
  assert.equal(step(), 1);
  assert.equal(entries.length, 2);
  press(-1);
  await settle();
  assert.equal(boxes[1].open, false);
});

test('a window that is saving stays open and keeps its step', async () => {
  let saving = true;
  const { boxes, step, press } = app({ dialogs: [() => saving] });
  boxes[0].set(true);
  await settle();
  press(-1);
  await settle();
  assert.equal(boxes[0].open, true);
  assert.equal(step(), 1);
  saving = false;
  press(-1);
  await settle();
  assert.equal(boxes[0].open, false);
  assert.equal(step(), 0);
});

test('a page opened from a dialog page returns to that dialog', async () => {
  const { navigation, open, boxes, press, name, step } = app({ dialogs: [undefined] });
  open({ tab: 'tools' });
  boxes[0].set(true);
  await settle();
  open({ tab: 'tools', record: 'r' }, () => boxes[0].set(true));
  boxes[0].set(false);
  await settle();
  assert.equal(step(), 3);
  press(-1);
  await settle();
  assert.deepEqual([name(), boxes[0].open, step()], ['tools', true, 2]);
  navigation.back();
  navigation.back();
  await settle();
  assert.deepEqual([name(), boxes[0].open, step()], ['home', false, 0]);
});

test('locking clears the pages: neither Back nor Forward shows one again', async () => {
  const { navigation, open, press, shown, step, entries } = app();
  open({ tab: 'browse', collection: 'password', search: 'private words' });
  open({ tab: 'browse', collection: 'password', record: 'secret-id' });
  await settle();
  assert.deepEqual(entries.map(entry => Object.keys(entry)), [['hirzStep'], ['hirzStep'], ['hirzStep']]);
  navigation.clear();
  await settle();
  assert.equal(step(), 0);
  for (const delta of [1, 2]) {
    press(delta);
    await settle();
    assert.equal(step(), 0);
  }
  assert.equal(navigation.back(), false);
  assert.equal(shown.length, 0);
});

test('a step that the browser takes late closes nothing, and Back still works after it', async () => {
  for (const fixed of [false, true]) {
    const delays = [];
    const { boxes, step, press, entries } = app({ dialogs: [undefined, undefined, undefined], delays, fixed });
    for (const box of boxes) {
      box.set(true);
      await settle();
    }
    delays.push(1100); // Closing the last two takes longer than the app waits.
    boxes[2].set(false);
    boxes[1].set(false);
    await settle();
    boxes[1].set(true);
    boxes[2].set(true);
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.deepEqual(boxes.map(box => box.open), [true, true, true], `fixed: ${fixed}`);
    assert.equal(entries[step()].hirzStep, 3);
    for (const open of [[true, true, false], [true, false, false], [false, false, false]]) {
      press(-1);
      await settle();
      assert.deepEqual(boxes.map(box => box.open), open, `fixed: ${fixed}`);
    }
  }
});

test('two late steps in a row close nothing', async () => {
  const delays = [];
  const { boxes } = app({ dialogs: [undefined, undefined], delays });
  for (const box of boxes) {
    box.set(true);
    await settle();
  }
  delays.push(1500, 1500);
  boxes[1].set(false);
  await new Promise(resolve => setTimeout(resolve, 1050));
  boxes[1].set(true);
  await settle();
  boxes[1].set(false); // The second step begins while the first one is still on its way.
  await settle();
  boxes[1].set(true);
  await new Promise(resolve => setTimeout(resolve, 1800));
  assert.deepEqual(boxes.map(box => box.open), [true, true]);
});

test('steps left over from before a reload are removed', async () => {
  const { step, shown } = app({ entries: [{ hirzStep: 0 }, { hirzStep: 1 }, { hirzStep: 2 }] });
  await settle();
  assert.equal(step(), 0);
  assert.equal(shown.length, 0);
});

test('a page opened directly goes back to its parents', async () => {
  const { navigation, page, name, step } = app();
  const trail = ['folder', '', undefined];
  let parent = { tab: 'browse', collection: 'folder', folder: 'work' };
  for (const collection of trail) {
    parent = parentPage(parent);
    if (collection !== undefined) assert.equal(parent.collection, collection);
  }
  assert.equal(parent.tab, 'home');
  assert.equal(parentPage(parent), undefined);
  assert.equal(parentPage({ tab: 'profile' }).tab, 'home');
  const behind = [];
  for (let page = { tab: 'home', accounts: 'password' }; page.accounts; page = parentPage(page)) behind.push(parentPage(page));
  assert.deepEqual(behind.map(page => page.accounts || page.tab), ['add', 'switch', 'profile']);
  assert.equal(parentPage({ tab: 'profile', accounts: 'manage' }).accounts, 'switch');
  assert.equal(parentPage({ tab: 'home', notifications: true }).notifications, false);
  assert.equal(parentPage({ tab: 'home', record: 'r', passwords: 'r' }).record, 'r');
  navigation.start({ tab: 'browse', collection: 'note', record: 'r' });
  await settle();
  assert.equal(step(), 3);
  navigation.back();
  assert.equal(name(), 'note');
  navigation.back();
  assert.deepEqual([page().tab, page().collection], ['browse', '']);
  navigation.back();
  assert.equal(name(), 'home');
});

test('a page that was deleted is skipped, and Home clears the pages behind it', async () => {
  const missing = new Set();
  const { navigation, open, name, step } = app({ missing });
  open({ tab: 'browse' });
  open({ tab: 'browse', collection: 'folder', folder: 'work' });
  open({ tab: 'profile' });
  missing.add('work');
  navigation.back();
  assert.equal(name(), 'browse');
  await settle();
  assert.equal(step(), 1);
  open({ tab: 'tools' });
  navigation.start();
  await settle();
  assert.equal(step(), 0);
});

test('very long visits keep Home at the start and stay inside the browser limit', async () => {
  const { navigation, open, page, step } = app();
  for (let count = 0; count < 60; count++) open({ tab: count % 2 ? 'tools' : 'profile' });
  await settle();
  assert.equal(step(), 30);
  for (let count = 0; count < 30; count++) navigation.back();
  assert.equal(page().tab, 'home');
  await settle();
  assert.equal(step(), 0);
});

test('the sign-in page opens after the steps of the app are gone', async () => {
  const { navigation, open, step } = app();
  open({ tab: 'profile' });
  await settle();
  let at;
  navigation.leave(() => { at = step(); });
  await settle();
  assert.equal(at, 0);
});

test('the bottom bar looks as the owner approved it', () => {
  const read = path => readFileSync(new URL(`../web/${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const style = read('style.css');
  const seen = {
    // Every rule and color of the bar, wherever it stands in the file.
    rules: style.match(/^[^\n{}]*(?:\.bottom-bar|\.workspace-nav|\.profile-tab-photo|\.icon-nav-)[^{}]*\{[^{}]*\}/gm).join('\n'),
    colors: style.match(/--(?:bar(?:-\w+)?|bottom-bar-height): [^;]+;/g).join('\n'),
    font: style.match(/font-family: [^;]+;\s*font-size: [^;]+;/)[0],
    markup: read('index.html').match(/<aside class="bottom-bar"[\s\S]*?<\/aside>/)[0],
    ...Object.fromEntries(['home', 'browse', 'tools', 'profile'].map(name => [name, read(`icons/ui/icon-nav-${name}.svg`).trim()])),
  };
  const marks = Object.fromEntries(Object.entries(seen).map(([name, text]) => [name, createHash('sha256').update(text).digest('hex').slice(0, 12)]));
  // Only when the owner asks for another bar: put the new marks here.
  assert.deepEqual(marks, {
    rules: '0edf36f5e342',
    colors: 'f2c38ee2e107',
    font: '353c93014952',
    markup: 'c49ea028215f',
    home: '3973f97409b4',
    browse: '029c58e2af92',
    tools: 'ff032aa12ce8',
    profile: '8de3b3d376dd',
  });
});
