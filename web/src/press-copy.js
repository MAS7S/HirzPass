const holdMs = 500;
const movementLimit = 10;

// Run on pointerup so touch browsers grant clipboard user activation.
export function pressToCopy(target, description, copy) {
  target.dataset.pressCopy = '';
  target.setAttribute('aria-description', description);
  target.setAttribute('aria-keyshortcuts', 'Control+C Meta+C');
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
  target.addEventListener('keydown', event => {
    if (!eligible(event.target) || !(event.ctrlKey || event.metaKey) || event.altKey ||
        event.shiftKey || event.key.toLowerCase() !== 'c') return;
    if (editable && target.selectionStart !== target.selectionEnd) return;
    event.preventDefault();
    if (!event.repeat) copy();
  });
}
