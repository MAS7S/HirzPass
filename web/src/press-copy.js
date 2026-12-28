const holdMs = 500;
const movementLimit = 10;

/** Selects a row with a long press, at the moment the time is over. `rows` is the selector of what can be held. */
export function holdToSelect(list, rows, select) {
  let press, timer, held = false;
  const stop = () => { clearTimeout(timer); press = undefined; };
  list.addEventListener('pointerdown', event => {
    stop();
    held = false;
    const row = event.isPrimary && event.button === 0 && event.target.closest(rows);
    if (!row) return;
    press = { id: event.pointerId, x: event.clientX, y: event.clientY };
    timer = setTimeout(() => {
      press = undefined;
      held = select(row); // The list can be drawn again meanwhile, so `select` looks whether the item is still there.
    }, holdMs);
  });
  // The row is drawn again while it is held, so the end of the press is heard on the whole page.
  document.addEventListener('pointermove', event => {
    if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > movementLimit) stop();
  }, { passive: true });
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, stop);
  list.addEventListener('contextmenu', event => {
    if (held || press) event.preventDefault();
  });
  // The click that ends a long press selects nothing more.
  list.addEventListener('click', event => {
    if (!held || event.detail === 0) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

/** Ctrl+C or Command+C on a control copies what it stands for. */
export function keysToCopy(target, copy, eligible = event => event.target === target) {
  target.setAttribute('aria-keyshortcuts', 'Control+C Meta+C');
  target.addEventListener('keydown', event => {
    if (!eligible(event) || !(event.ctrlKey || event.metaKey) || event.altKey ||
        event.shiftKey || event.key.toLowerCase() !== 'c') return;
    event.preventDefault();
    if (!event.repeat) copy();
  });
}

// Run on pointerup so touch browsers grant clipboard user activation.
export function pressToCopy(target, description, copy) {
  target.dataset.pressCopy = '';
  target.setAttribute('aria-description', description);
  if (!target.matches('button, input, textarea, a[href], summary')) target.tabIndex = 0;

  let press, suppressClick;
  const editable = target.matches('input:not([readonly]), textarea:not([readonly])');
  const interactive = 'button, input, textarea, select, summary';
  const eligible = element => element.closest('[data-press-copy]') === target &&
    (!element.closest(interactive) || element.closest(interactive) === target);
  target.addEventListener('pointerdown', event => {
    suppressClick = false;
    press = event.isPrimary && event.button === 0 && eligible(event.target)
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, start: performance.now() }
      : undefined;
  });
  const moved = event => Math.hypot(event.clientX - press.x, event.clientY - press.y) > movementLimit;
  target.addEventListener('pointermove', event => {
    if (press?.id === event.pointerId && moved(event)) press = undefined;
  });
  for (const type of ['pointercancel', 'pointerleave', 'dragstart']) {
    target.addEventListener(type, () => { press = undefined; });
  }
  target.addEventListener('contextmenu', event => {
    if (eligible(event.target) && (!editable || event.pointerType === 'touch')) event.preventDefault();
  });
  target.addEventListener('pointerup', event => {
    if (press?.id !== event.pointerId) return;
    const complete = !moved(event) && performance.now() - press.start >= holdMs;
    press = undefined;
    if (!complete) return;
    suppressClick = true;
    copy();
  });
  target.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  keysToCopy(target, copy, event => eligible(event.target) && !(editable && target.selectionStart !== target.selectionEnd));
}
