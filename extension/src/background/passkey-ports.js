import { beginPasskey } from './passkeys.js';

export function passkeyPorts(services, runtime) {
  const pending = new Map();

  function attachPrompt(port) {
    const { sender } = port;
    const token = port.name.slice('hirz:prompt:'.length);
    const operation = pending.get(token);
    if (!operation || sender.frameId <= 0 || sender.tab?.id !== operation.tab ||
        sender.url?.split('#')[0] !== runtime.getURL('passkey.html')) {
      port.disconnect();
      return;
    }
    pending.delete(token);
    operation.attach(port);
  }

  function connect(port) {
    if (!runtime || port.sender?.id !== runtime.id) return;
    if (port.name.startsWith('hirz:prompt:')) return attachPrompt(port);
    if (port.name !== 'hirz:passkey') return;
    const token = crypto.randomUUID();
    const lifetime = new AbortController();
    let live = true;
    let started = false;
    let frame;
    let loading;
    const timer = setTimeout(() => finish({ error: 'NotAllowedError' }), 300_000);

    function finish(result) {
      if (!live) return;
      live = false;
      lifetime.abort();
      clearTimeout(timer);
      clearTimeout(loading);
      pending.delete(token);
      frame?.disconnect();
      if (result) {
        try { port.postMessage(result); } catch { /* Document already navigated. */ }
      }
      port.disconnect();
    }

    function reject(error) {
      finish({ error: ['SecurityError', 'InvalidStateError'].includes(error?.name) ? error.name : 'NotAllowedError' });
    }

    port.onDisconnect.addListener(() => finish());
    port.onMessage.addListener(async request => {
      if (started || !live) return;
      started = true;
      try {
        const operation = await beginPasskey(request, port.sender, { ...services, active: () => live, signal: lifetime.signal });
        if (!live) return;
        if (operation.fallback) return finish(operation);
        pending.set(token, {
          tab: port.sender.tab.id,
          attach(prompt) {
            frame = prompt;
            let busy = false;
            clearTimeout(loading);
            frame.onDisconnect.addListener(() => finish({ error: 'NotAllowedError' }));
            frame.onMessage.addListener(async message => {
              if (!live) return;
              if (message.action === 'cancel') return finish({ error: 'NotAllowedError' });
              if (message.action === 'browser') return finish({ fallback: true });
              if (!['confirm', 'unlock'].includes(message.action) || busy) return;
              busy = true;
              try {
                const result = await operation.decide(message);
                if (!live) return;
                if (result.prompt || result.passwordRequired) frame.postMessage(result);
                else finish(result);
              } catch (error) {
                // Nothing was stored. The window says so and can try again, and the website still waits.
                if (live && operation.create && !['SecurityError', 'InvalidStateError'].includes(error?.name)) {
                  frame.postMessage({ failed: true });
                } else reject(error);
              }
              finally { busy = false; }
            });
            frame.postMessage({ prompt: operation.prompt });
          },
        });
        // A restrictive site frame policy may block the extension document.
        loading = setTimeout(() => finish({ fallback: true }), 4000);
        port.postMessage({ show: token });
      } catch (error) { reject(error); }
    });
  }
  return connect;
}
