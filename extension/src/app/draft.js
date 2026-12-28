import { sendBackgroundMessage } from '../popup/rpc.js';

// The popup closes when the user clicks outside it. What was typed into an item then waits in the memory of the background
// worker, next to the open vault: never on disk, and gone when the vault locks.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function keepDrafts(app) {
  const { form, dialog } = app.editor;
  let opened;
  let sent = '';
  let timer;

  const read = () => ({
    values: Object.fromEntries([...form.elements].filter(field => field.name && !['extraWebsite', 'customValue'].includes(field.name) &&
      !['file', 'submit', 'button'].includes(field.type)).map(field => [field.name, field.type === 'checkbox' ? field.checked : field.value])),
    websites: [...form.querySelectorAll('[name=extraWebsite]')].map(field => field.value),
    customFields: app.editor.customFields(),
    reminderDate: app.editor.reminderDate(),
  });

  function send() {
    if (!opened || !dialog.open || !app.vaultId()) return;
    const now = read();
    const values = Object.fromEntries(Object.entries(now.values).filter(([name, value]) => value !== opened.values[name]));
    const changed = { values };
    for (const part of ['websites', 'customFields', 'reminderDate']) if (!same(now[part], opened[part])) changed[part] = now[part];
    if (!Object.keys(values).length && Object.keys(changed).length === 1 && !sent) return;
    const draft = { id: app.editor.itemId(), type: now.values.type, documentKind: opened.values.documentKind, page: app.currentPage(), ...changed };
    const text = JSON.stringify(draft);
    if (text === sent) return;
    sent = text;
    void sendBackgroundMessage('hirz:setDraft', { vaultId: app.vaultId(), draft });
  }

  function start() {
    opened = read();
    clearInterval(timer);
    timer = setInterval(send, 500); // Buttons such as "Generate password" fill a field without an event.
  }
  new MutationObserver(() => { if (dialog.open && !opened) start(); }).observe(dialog, { attributeFilter: ['open'] });
  form.addEventListener('input', send);
  globalThis.addEventListener('pagehide', send, { capture: true });
  // Saving, Back and locking all close the editor. Closing the popup does not.
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearInterval(timer);
    opened = undefined;
    if (sent) void sendBackgroundMessage('hirz:setDraft', {});
    sent = '';
  });

  /** Opens the editor as it was left. Only the changed fields are put back, so a newer change from another device stays. */
  return async function restore() {
    const vaultId = app.vaultId();
    if (!vaultId || dialog.open) return;
    const { draft } = await sendBackgroundMessage('hirz:getDraft', { vaultId });
    if (!draft || app.vaultId() !== vaultId || dialog.open) return;
    const row = draft.id && app.rows().find(item => item.id === draft.id && item.info && !item.info.trashed && !item.conflict);
    if (draft.id && !row) return void sendBackgroundMessage('hirz:setDraft', {});
    if (draft.page) app.openPage(draft.page);
    await app.editor.open(row || undefined, draft.type, draft.documentKind);
    if (!dialog.open) return;
    start();
    app.editor.restore(draft);
    send();
  };
}
