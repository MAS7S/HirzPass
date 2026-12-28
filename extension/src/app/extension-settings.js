import { sendBackgroundMessage } from '../popup/rpc.js';
import { element, icon } from './element.js';

const row = (id, glyph, word) => element('label', { class: 'check-setting' }, icon(glyph),
  element('span', { class: 'setting-copy' }, element('span', { id: `${id}-label`, word }), element('small', { word: `${word}Help` })),
  element('input', { id, type: 'checkbox', role: 'switch', 'aria-labelledby': `${id}-label` }));

/** Adds the settings of the extension beside those of the app. This runs before the app arranges its settings. */
export function addSettings(readPrefs) {
  const column = document.querySelector('#security-settings .settings-column');
  if (!column) return;
  column.firstElementChild.after(element('section', { class: 'setting-group' },
    row('site-passkeys', 'icon-tabler-key', 'passkeys'), row('copy-code', 'icon-tabler-clipboard', 'copyCode')));
  document.querySelector('#wide-settings [data-rows^="fill-settings"]').closest('section').after(element('section', {},
    element('h3', { word: 'heading' }), element('div', { class: 'setting-group', 'data-rows': 'site-passkeys copy-code' })));

  const passkeys = document.getElementById('site-passkeys');
  const copyCode = document.getElementById('copy-code');
  const show = saved => {
    passkeys.checked = saved.passkeysEnabled !== false;
    copyCode.checked = saved.autoCopyTotp !== false;
  };
  const change = async () => {
    const saved = await readPrefs();
    const { ok } = await sendBackgroundMessage('hirz:setPreferences', { theme: saved.theme ?? 'system', language: saved.language ?? 'en',
      passkeysEnabled: passkeys.checked, autoCopyTotp: copyCode.checked });
    if (!ok) show(await readPrefs());
  };
  passkeys.onchange = copyCode.onchange = () => void change();
  const refresh = () => void readPrefs().then(show);
  chrome.storage.onChanged.addListener(refresh); // The other page may have changed them.
  refresh();
}
