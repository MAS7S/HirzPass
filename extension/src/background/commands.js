import { translate } from '../popup/i18n.js';

const actions = ['login', 'username', 'password', 'copy', 'generate'];

export async function installMenus(menus, language) {
  if (!menus) return;
  await menus.removeAll();
  const root = { id: 'hirz', title: 'HirzPass', contexts: ['editable'] };
  menus.create(root);
  for (const kind of actions) {
    menus.create({
      parentId: root.id, id: 'hirz-' + kind, contexts: root.contexts,
      title: translate(language, 'menu.' + kind),
    });
  }
}

export async function dispatchCommand(tabs, command, tab) {
  if (command === 'hirz-quick-fill') {
    const [active] = await tabs.query({ active: true, currentWindow: true });
    if (Number.isInteger(active?.id)) {
      return tabs.sendMessage(active.id, { action: 'hirz:quickFill' }, { frameId: 0 });
    }
    return;
  }
  const kind = actions.find(action => command?.menuItemId === 'hirz-' + action);
  if (!kind || !command.editable || !Number.isInteger(tab?.id)) return;
  return tabs.sendMessage(tab.id, { action: 'hirz:contextFill', kind }, { frameId: command.frameId ?? 0 });
}
