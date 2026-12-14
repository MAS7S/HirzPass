export function formatCardExpiry(value, { deleting = false } = {}) {
  const digits = value.replace(/\D/g, '').slice(0, 6);
  if (digits.length < 2 || (digits.length === 2 && deleting && !value.includes('/'))) return digits;
  return `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

export function connectCardReader({ device, editor, dialog, control, label, t, active }) {
  let attempt = 0;
  let running = false;
  let mayStart = true;
  const ready = () => active() && dialog.matches(':modal') && !document.hidden && editor.elements.type.value === 'card';
  const caption = key => { label.textContent = t(`editor.nfc${key}`); };

  function stop() {
    if (!running) return;
    ++attempt;
    running = false;
    void device.stopCardReader().catch(() => {});
  }

  async function refresh({ clicked = false } = {}) {
    if (!ready()) { stop(); return; }
    if (running) return;
    const ticket = ++attempt;
    const state = await device.cardNfcStatus().catch(() => null);
    if (ticket !== attempt || !ready()) return;
    control.hidden = !state?.supported;
    if (!state?.supported) return;
    if (!state.enabled) {
      caption('Off');
      if (clicked) await device.openCardNfcSettings().catch(() => caption('Unavailable'));
      return;
    }
    const number = editor.elements.cardNumber;
    const expiry = editor.elements.expiry;
    if (number.value && expiry.value) { caption('Ready'); return; }
    if (!clicked && (!mayStart || number.value || expiry.value)) { caption('Ready'); return; }
    mayStart = false;
    running = true;
    caption('Reading');
    const result = await device.readCardNfc().catch(() => null);
    if (ticket !== attempt) return;
    running = false;
    if (!ready()) return;
    if (/^\d{12,19}$/.test(result?.number ?? '') && /^(0[1-9]|1[0-2])\/\d{2}$/.test(result?.expiry ?? '') &&
        (!number.value || number.value.replace(/\D/g, '') === result.number)) {
      if (!number.value) number.value = result.number;
      if (!expiry.value) expiry.value = result.expiry;
      caption('Added');
    } else {
      caption('Unavailable');
    }
  }

  control.onclick = () => { if (!running) void refresh({ clicked: true }); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else void refresh(); });
  return {
    open() { mayStart = true; control.hidden = true; void refresh(); },
    close() { ++attempt; stop(); control.hidden = true; label.textContent = ''; },
    refresh,
    stop,
  };
}
