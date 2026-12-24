// The one press effect for the web app, Android and Windows: a faint ripple from the touched point.
//
// Nothing marks a row as pressed, so nothing can stay behind when another page or app opens during a
// touch. The ripple is an extra layer with a fixed length, invisible (style.css) once it has run.

const PRESSABLE = `button, summary, a[href], [role="button"],
  label:has(input:is([type="checkbox"], [type="radio"], [type="file"])), .setting-group label:has(select)`;
const DISABLED = ':disabled, [aria-disabled="true"], label:has(:disabled)';
const DURATION = 400;
const REDUCED_DURATION = 160;

let layer;

export function clearPress() {
  layer?.remove();
  layer = undefined;
}

function press(event) {
  clearPress();
  if (!event.isPrimary || event.button !== 0) return;
  const target = event.target.closest?.(PRESSABLE);
  if (!target || target.matches(DISABLED)) return;

  const added = document.createElement('span');
  const ripple = document.createElement('span');
  added.className = 'press-effect';
  added.setAttribute('aria-hidden', 'true');
  added.append(ripple);
  target.append(added);
  layer = added;

  const box = added.getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  // Reaches the farthest corner, so the whole row is covered before the fade.
  const radius = Math.hypot(Math.max(x, box.width - x), Math.max(y, box.height - y));
  Object.assign(ripple.style, {
    left: `${x - radius}px`, top: `${y - radius}px`, width: `${radius * 2}px`, height: `${radius * 2}px`,
  });
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // It starts from nothing, so the first moment of a scroll does not flash.
  const animation = ripple.animate(reduced
    ? [{ opacity: 0 }, { opacity: 1, offset: 0.3 }, { opacity: 0 }]
    : [{ transform: 'scale(.12)', opacity: 0 }, { opacity: 1, offset: 0.15 },
      { transform: 'scale(1)', opacity: 1, offset: 0.55 }, { transform: 'scale(1)', opacity: 0 }],
  { duration: reduced ? REDUCED_DURATION : DURATION, easing: 'ease-out' });
  animation.onfinish = () => {
    if (layer === added) clearPress();
  };
}

export function bindPressEffect() {
  const root = document.documentElement;
  // After a touch the browser keeps :hover on the touched row, also on a computer with a touch screen.
  const pointer = event => { root.classList.toggle('touch-input', event.pointerType === 'touch'); };
  const quiet = { capture: true, passive: true };
  document.addEventListener('pointerover', pointer, quiet);
  document.addEventListener('pointerdown', event => { pointer(event); press(event); }, quiet);
  // A scroll, or another app or page in front, ends the effect at once. Lifting the finger lets the short
  // animation finish: a quick tap would otherwise show nothing.
  document.addEventListener('pointercancel', clearPress, quiet);
  document.addEventListener('visibilitychange', clearPress);
  document.addEventListener('resume', clearPress); // Sent by Capacitor when the Android app returns.
  window.addEventListener('pagehide', clearPress);
  window.addEventListener('pageshow', clearPress);
}
