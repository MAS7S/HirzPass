import { findMatchingItems, parseMatchUrl } from '../core/domain-match.js';
import { sendBackgroundMessage } from '../popup/rpc.js';
import { element, icon } from './element.js';
import { applyWords, word } from './words.js';

const query = new URLSearchParams(location.search);
const quick = query.get('mode') === 'quickfill';
const errors = { 'autofill.noFields': 'noFields', 'autofill.tabMismatch': 'otherSite' };

async function openTab() {
  const asked = Number(query.get('tabId') ?? NaN);
  const tab = (Number.isInteger(asked) && await chrome.tabs.get(asked).catch(() => null)) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const site = parseMatchUrl(tab?.url ?? '');
  return Number.isInteger(tab?.id) && site ? { id: tab.id, origin: site.origin, host: site.host } : undefined;
}

/** The items of the website behind the popup, at the top of Home, with a button that fills them in. */
export async function showSite(app) {
  const site = await openTab().catch(() => undefined);
  const section = element('section', { id: 'site-items', hidden: '' },
    element('div', { class: 'site-heading' }, element('h2', { word: 'site' }), element('bdi', { dir: 'ltr' }, site?.host ?? '')),
    element('div', { class: 'site-list' }));
  document.querySelector('.records-content').prepend(section);
  applyWords(section);

  async function fill(kind, details, button) {
    if (button) button.disabled = true;
    const result = await sendBackgroundMessage('hirz:fillTab', { tabId: site.id, origin: site.origin, kind, ...details });
    if (button) button.disabled = false;
    if (result.ok) {
      if (details.id) app.noteItemUse(details.id);
      if (quick && kind === 'login') globalThis.close();
      else app.message(word(kind === 'generated' ? 'inserted' : 'filled'));
    } else app.message(errors[result.errorKey] ? word(errors[result.errorKey]) : app.t(result.errorKey ?? 'error.generic'));
    return result.ok;
  }

  const matches = () => {
    if (!site || !app.vaultId()) return [];
    const rows = app.rows().filter(({ info, conflict }) => info && !conflict && !info.trashed && (info.type ?? 'password') === 'password');
    return findMatchingItems(site.origin, rows.map(row => ({ ...row.info, id: row.id, row }))).map(({ item }) => item.row);
  };

  function draw() {
    const page = app.currentPage();
    const found = page.tab === 'home' && !page.search?.trim() && !page.filter && !app.selecting() ? matches() : [];
    section.hidden = !found.length;
    section.querySelector('.site-list').replaceChildren(...found.map(row => {
      const tile = app.renderRecord(row);
      const add = (key, kind) => {
        const button = element('button', { type: 'button', class: 'site-fill' }, word(key));
        button.onclick = () => void fill(kind, { id: row.id }, button);
        tile.lastElementChild.before(button);
      };
      if (row.info.hasTotp) add('fillCode', 'totp');
      add('fill', 'login');
      return tile;
    }));
  }
  new MutationObserver(draw).observe(document.getElementById('records'), { childList: true });

  const actions = document.querySelector('.generator-actions');
  if (site && actions) {
    const insert = element('button', { type: 'button', id: 'generator-insert' }, icon('icon-tabler-forms'), element('span', { word: 'insert' }));
    insert.onclick = () => void fill('generated', { value: document.getElementById('generator-result').textContent }, insert);
    actions.append(insert);
    applyWords(actions);
  }

  return {
    draw,
    /** The user chose "Unlock and fill" on the website: finish it as soon as the vault is open. */
    async finishFill() {
      if (!site || !app.vaultId()) return;
      const waiting = await sendBackgroundMessage('hirz:consumePendingFill', { tabId: site.id });
      if (!waiting.ok || !waiting.hasPending || waiting.origin !== site.origin) return;
      const found = matches();
      if (found.length === 1 || (found.length && !quick)) await fill('login', { id: found[0].id });
    },
  };
}
