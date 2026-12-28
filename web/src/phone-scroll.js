// On a phone, in the popup of the extension and in every other narrow window the page itself never moves:
// `main` scrolls between the bars. A wide window keeps the normal scrolling of a page.
const BARS = '.app-bar, #workspace-title-bar, #workspace-toolbar, .settings-title, .editor-bar, .screen-heading, .form-page > * > .accounts-back';
const MARK = 30, EDGE = 6, REST = 1000, FOLLOWS = 400;
const root = document.documentElement;
const wide = () => root.hasAttribute('data-wide');

/** The part that scrolls the pages under the dialogs. */
export const pageScroller = () => wide() ? document.scrollingElement : document.querySelector('main');

const shown = element => element.getClientRects().length > 0;

/** The height of the bar that the search field stays under. */
function measureBars() {
  const main = document.querySelector('main');
  const bars = main.querySelectorAll('.app-bar, #workspace-title-bar');
  if (!bars.length) return;
  const measure = () => {
    const bar = [...bars].findLast(shown);
    main.style.setProperty('--bars', `${bar?.offsetHeight ?? 0}px`);
  };
  const observer = new ResizeObserver(measure);
  for (const bar of bars) observer.observe(bar);
}

/** One small mark beside what is being scrolled. It takes no clicks and goes away soon after the last move. */
function showScrollMark() {
  const mark = document.createElement('div');
  if (!mark.showPopover) return;
  mark.id = 'scroll-mark';
  mark.popover = 'manual';
  mark.setAttribute('aria-hidden', 'true');
  let scroller, top, length, rest, gone, touched = -FOLLOWS;
  // The app also scrolls, for example to the top of a page it opens. That shows nothing.
  for (const type of ['touchmove', 'wheel', 'keydown', 'pointermove']) {
    document.addEventListener(type, event => { if (type !== 'pointermove' || event.buttons) touched = event.timeStamp; }, { capture: true, passive: true });
  }

  function measure(target) {
    const box = target.getBoundingClientRect();
    top = Math.max(box.top, 0);
    let end = Math.min(box.bottom, innerHeight);
    for (const bar of target.querySelectorAll(BARS)) {
      const place = shown(bar) && bar.getBoundingClientRect();
      if (place && place.top <= top + 1 && getComputedStyle(bar).position === 'sticky') top = place.bottom;
    }
    const nav = document.querySelector('.bottom-bar');
    if (target.localName === 'main' && nav && shown(nav)) end = Math.min(end, nav.getBoundingClientRect().top);
    top += EDGE;
    length = end - EDGE - MARK - top;
    mark.style.left = `${Math.min(box.right, root.clientWidth) - 7}px`;
  }

  document.addEventListener('scroll', ({ target, timeStamp }) => {
    const room = target.scrollHeight - target.clientHeight;
    if (wide() || !(target instanceof HTMLElement) || target.matches('input, textarea') || room < 2) return;
    if (!(scroller === target && mark.classList.contains('moving')) && timeStamp - touched > FOLLOWS) return;
    if (scroller !== target || !mark.matches(':popover-open')) {
      scroller = target;
      // Shown again, it stands above a dialog that opened meanwhile.
      if (mark.matches(':popover-open')) mark.hidePopover();
      mark.showPopover();
    }
    measure(target);
    if (length < MARK) return;
    clearTimeout(rest);
    clearTimeout(gone);
    mark.classList.add('moving');
    mark.style.transform = `translateY(${top + length * Math.min(1, Math.max(0, target.scrollTop / room))}px)`;
    rest = setTimeout(() => {
      mark.classList.remove('moving');
      gone = setTimeout(() => mark.hidePopover(), 300);
    }, REST);
  }, { capture: true, passive: true });
  document.body.append(mark);
}

export function startPhoneScroll() {
  measureBars();
  showScrollMark();
}
