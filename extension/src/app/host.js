import { activeAccount, hasAccountList, settingName } from '../../../web/src/accounts.js';
import { SESSION_CHANGED, sendBackgroundMessage } from '../popup/rpc.js';
import { CryptoSession, onSettled, usesSharedVault } from './crypto-session.js';
import { keepDrafts } from './draft.js';
import { element, icon } from './element.js';
import { addSettings } from './extension-settings.js';
import { page } from './page-id.js';
import { showSite } from './site.js';
import { applyWords } from './words.js';

// The parts of the extension around the app's own pages. The popup shows the phone design and the full page the laptop
// design, because the popup is narrow. Everything on them is the app itself.
const PREFS = 'hirz:prefs';
// The sign-in page belongs to the page that opened it. The other two know what they are, whatever was open in this tab before.
export const popup = location.pathname.endsWith('/popup.html')
  || !location.pathname.endsWith('/vault.html') && sessionStorage.getItem('hirz.home') === './popup.html';
try { sessionStorage.setItem('hirz.home', popup ? './popup.html' : './vault.html'); } catch { /* It then opens the full page. */ }
document.documentElement.classList.toggle('extension-popup', popup);
const back = document.getElementById('sign-in-back');
if (back) back.href = popup ? './popup.html' : './vault.html';

const readPrefs = async () => (await chrome.storage.local.get(PREFS))[PREFS] ?? {};

// The background worker draws on websites in the same language and look, and signs in as the same account.
const prefs = await readPrefs();
for (const name of ['theme', 'language']) {
  if (prefs[name] && localStorage.getItem(settingName(name)) === null) localStorage.setItem(settingName(name), prefs[name]);
}
/** Tells the background worker which account is in use. Before the first list there is only the one of before an update. */
export async function tellAccount() {
  if (!hasAccountList()) return;
  const account = activeAccount();
  await sendBackgroundMessage('hirz:useAccount', { account: account && !account.out
    ? { uid: account.uid, email: account.email, scope: account.first ? '' : account.uid } : null });
}
await tellAccount();
// The popup closed for Google's window and is back: go on where the user was.
if (location.pathname.endsWith('/popup.html') && await googleWaiting()) {
  location.replace('./auth.html');
  await new Promise(() => {});
}
addSettings(readPrefs);

async function googleWaiting() { return (await sendBackgroundMessage('hirz:googleWaiting')).waiting === true; }

async function tellLook() {
  const saved = await readPrefs();
  const theme = localStorage.getItem(settingName('theme')) ?? 'system';
  const language = document.documentElement.lang === 'ar' ? 'ar' : 'en';
  if (saved.theme === theme && saved.language === language) return;
  await sendBackgroundMessage('hirz:setPreferences', { theme, language, passkeysEnabled: saved.passkeysEnabled !== false });
}

let told = 0;
for (const name of ['pointerdown', 'keydown', 'input']) document.addEventListener(name, event => {
  if (!event.isTrusted || !usesSharedVault() || Date.now() - told < 10_000) return;
  told = Date.now();
  void sendBackgroundMessage('hirz:touchActivity', { page });
}, { capture: true, passive: true });

export const host = {
  popup,
  googleWaiting,
  home: popup ? './popup.html' : './vault.html',
  openVault: () => CryptoSession.attach(),
  /** The app calls this once, at its end, with what the extension needs of it. */
  connect(app) {
    new MutationObserver(() => {
      applyWords();
      void tellLook();
    }).observe(document.documentElement, { attributeFilter: ['lang', 'data-theme'] });
    applyWords();
    void tellLook();
    let toFullScreen = false;
    let forget = () => {};
    if (popup) {
      const full = element('button', { type: 'button', id: 'full-screen', class: 'action-icon', 'data-word-label': 'fullScreen' }, icon('icon-full-screen'));
      full.onclick = async () => {
        toFullScreen = true;
        await chrome.tabs.create({ url: chrome.runtime.getURL('vault.html') });
        window.close();
      };
      document.querySelector('.top-actions').prepend(full);
      applyWords();
      const restoreDraft = keepDrafts(app);
      const site = showSite(app);
      let opened;
      this.refreshed = async () => {
        const vaultId = app.vaultId();
        const { draw, finishFill } = await site;
        draw();
        if (!vaultId || opened === vaultId) return;
        opened = vaultId;
        await finishFill();
        await restoreDraft();
      };
      forget = () => { opened = undefined; };
    }
    // The page cannot empty the clipboard after it closed.
    globalThis.addEventListener('pagehide', () => {
      const left = app.copiedUntil() - Date.now();
      if (left > 0) void sendBackgroundMessage('hirz:scheduleClipboardClear', { after: left });
    }, { capture: true });
    // "Lock when leaving the app" also means closing the popup or the tab.
    globalThis.addEventListener('pagehide', () => {
      if (app.locksOnLeaving() && !toFullScreen) void sendBackgroundMessage('hirz:lockVault');
    }, { capture: true });
    new MutationObserver(() => {
      if (!app.vaultId()) forget();
      else void sendBackgroundMessage('hirz:vaultShown'); // For websites, this is now the vault in use, also after it locks.
    })
      .observe(document.getElementById('shell'), { attributeFilter: ['data-view'] });
    onSettled(() => void follow(app));
    chrome.runtime.onMessage.addListener((message, sender) => {
      if (sender.tab) return;
      if (message?.action === 'hirz:active' && message.from !== page) document.dispatchEvent(new Event('touchstart'));
      if (message?.action === 'hirz:refresh' && message.from !== page && app.vaultId()) void app.refresh();
      if (message?.action === SESSION_CHANGED) void follow(app);
    });
  },
};

/** Another page, or the time that ran out, locked or opened the vault that all pages share. */
async function follow(app) {
  const shown = app.vaultId();
  if (!shown && usesSharedVault()) return; // This page is just opening it.
  const status = await sendBackgroundMessage('hirz:vaultStatus');
  if (!status.ok) return;
  if (shown && app.vaultId() === shown && (!status.unlocked || status.vaultId !== shown)) app.lockedElsewhere();
  else if (!shown && status.unlocked) await app.openShared();
}
