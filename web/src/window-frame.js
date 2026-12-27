// The title bar of the Windows app on a wide page. The app draws it itself, so the header stands beside the window
// buttons. A narrow window, and any window where this fails, keeps the title bar of Windows.
import { invoke } from '@tauri-apps/api/core';
import { t } from './i18n.js';

const BUTTONS = [['minimize', 'window.minimize', 'minimize'], ['toggle_maximize', 'window.maximize', 'maximize'], ['close', 'action.close', 'close']];

export function createWindowFrame(desktop, root = window) {
  const { document } = root;
  if (!desktop) return { apply() {}, follow() {} };
  const page = document.documentElement;
  const bar = document.createElement('div');
  bar.className = 'window-drag';
  bar.dataset.tauriDragRegion = '';
  const box = document.createElement('div');
  box.className = 'window-buttons';
  for (const [command, label, name] of BUTTONS) {
    const control = document.createElement('button');
    control.type = 'button';
    control.tabIndex = -1; // As in every Windows title bar: the keyboard has Alt+F4 and Alt+Space.
    control.dataset.window = command;
    control.dataset.i18nLabel = label;
    control.setAttribute('aria-label', t(label));
    control.onclick = () => void invoke(`plugin:window|${command}`).catch(() => {});
    const icon = document.createElement('span');
    icon.className = `icon icon-win-${name}`;
    icon.setAttribute('aria-hidden', 'true');
    control.append(icon);
    box.append(control);
  }
  document.body.append(bar, box);

  let asked;
  return {
    apply(wide) {
      if (asked === wide) return;
      asked = wide;
      void invoke('plugin:window|set_decorations', { value: !wide }).then(() => wide, () => false)
        .then(own => { if (asked === wide) page.toggleAttribute('data-window', own); });
    },
    /** An open dialog holds everything outside it, so the buttons move into it. Settings fill the window, so there the strip that drags it moves too. */
    follow(dialog) {
      const host = dialog?.open ? dialog : document.body;
      if (box.parentElement !== host) host.append(box);
      const strip = host.matches('#security-settings, .feature-settings-dialog') ? host : document.body;
      if (bar.parentElement !== strip) strip.append(bar);
    },
  };
}
