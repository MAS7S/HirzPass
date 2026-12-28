import { addGeneratorHistory, deleteGeneratorHistory, generateWords, readGeneratorHistory } from './generator-history.js';

const CHARACTER_OPTIONS = ['upper', 'lower', 'digits', 'symbols'];
const ALPHABET_SIZES = [26, 26, 10, 21];
const HISTORY_MASK = '•'.repeat(20);

export function createPasswordGenerator({
  el, node, button, action, t, number, language, message, copySecret, bindCopy,
  getSession, getProfileId, platform, save,
}) {
  const generator = el('tool-generator');
  const form = el('tool-generator-form');
  const result = el('generator-result');
  const strength = el('generator-strength');
  const copy = el('generator-copy-btn');
  const saveButton = el('generator-save-btn');
  const useButton = el('generator-use-btn');
  const history = el('generator-history');
  const historyList = el('generator-history-list');
  const options = el('generator-history-options');
  const clearConfirm = el('generator-history-confirm');
  const revealAll = el('generator-history-reveal');
  const historyRemove = el('generator-history-confirm-clear');
  const revealed = new Map();
  const pendingReveal = new Set();
  let mode = 'characters';
  let use; // Set while the form of an item has the generator open: it takes the password.
  let preview;
  let request = 0;
  let historyRequest = 0;

  function icon(name) {
    const glyph = node('span', '', name === 'eye' ? 'icon field-eye-icon' : 'icon icon-' + name);
    glyph.setAttribute('aria-hidden', 'true');
    return glyph;
  }

  function control(label, glyph, run) {
    const actionButton = button('', run, 'action-icon');
    actionButton.setAttribute('aria-label', t(label));
    actionButton.title = t(label);
    actionButton.append(glyph === 'cross' ? node('span', '×', 'screen-cross') : icon(glyph));
    if (glyph === 'cross') actionButton.firstChild.setAttribute('aria-hidden', 'true');
    return actionButton;
  }

  function setPreview(next) {
    preview = next;
    result.replaceChildren();
    copy.disabled = !next;
    saveButton.disabled = !next;
    useButton.disabled = !next;
    strength.replaceChildren();
    strength.removeAttribute('data-strength');
    if (!next) return;
    if (mode === 'characters') {
      for (const part of next.password.split(/([0-9]+)/)) {
        if (/^\d/.test(part)) result.append(node('span', part, 'generated-digits'));
        else result.append(part);
      }
    } else {
      result.textContent = next.password;
    }
    const rating = next.bits >= 42 ? 'strong' : next.bits >= 28 ? 'fair' : 'weak';
    strength.dataset.strength = rating;
    strength.append(icon('shield'), t('generator.' + rating + (document.documentElement.hasAttribute('data-wide') ? 'Long' : '')));
  }

  function updateOptions() {
    for (const control of form.querySelectorAll('[data-generator-mode]')) {
      control.setAttribute('aria-pressed', String(control.dataset.generatorMode === mode));
    }
    el('generator-character-options').hidden = mode !== 'characters';
    el('generator-word-options').hidden = mode !== 'words';
    for (const id of ['generator-length', 'generator-words']) {
      form.querySelector(`output[for="${id}"]`).textContent = number(el(id).valueAsNumber);
    }
  }

  function remember(entry, worker) {
    if (!entry || entry.recorded) return Promise.resolve();
    if (entry.saving) return entry.saving;
    const profileId = getProfileId();
    if (!profileId || worker !== getSession()) return Promise.resolve();
    entry.saving = (async () => {
      const id = await worker.call('id');
      const envelope = await worker.call('seal', id, 1, { type: 'password', title: 'Generated password', password: entry.password });
      if (worker !== getSession() || profileId !== getProfileId()) return;
      addGeneratorHistory(profileId, { id, envelope, createdAt: entry.createdAt, platform });
      entry.recorded = true;
    })().finally(() => { entry.saving = undefined; });
    return entry.saving;
  }

  async function generate({ record = false } = {}) {
    const worker = getSession();
    if (!worker) return;
    const ticket = ++request;
    setPreview();
    form.querySelector('.form-message').textContent = '';
    try {
      const fields = form.elements;
      const wordMode = mode === 'words';
      const count = fields.words.valueAsNumber;
      const length = fields.namedItem('length').valueAsNumber;
      const flags = CHARACTER_OPTIONS.map(option => fields[option].checked);
      const alphabet = flags.reduce((sum, enabled, index) => sum + (enabled ? ALPHABET_SIZES[index] : 0), 0);
      const password = wordMode
        ? generateWords(count, fields.separator.value, fields.wordUpper.checked, fields.wordDigits.checked)
        : await worker.call('generate', length, ...flags);
      if (worker !== getSession() || !generator.open || ticket !== request) return;
      const bits = wordMode ? count * 11 : (length - flags.filter(Boolean).length + 1) * Math.log2(alphabet);
      const entry = { password, bits, createdAt: Date.now() };
      setPreview(entry);
      if (record) await remember(entry, worker);
    } catch {
      if (worker === getSession() && generator.open && ticket === request) {
        form.querySelector('.form-message').textContent = t(preview ? 'generator.historyWriteError' : 'error.generator');
      }
    }
  }

  for (const control of form.querySelectorAll('[data-generator-mode]')) {
    control.onclick = () => {
      if (mode === control.dataset.generatorMode) return;
      mode = control.dataset.generatorMode;
      updateOptions();
      void generate();
    };
  }
  form.addEventListener('input', event => {
    if (!event.target.matches('input, select')) return;
    updateOptions();
    void generate();
  });
  form.onsubmit = event => {
    event.preventDefault();
    void generate({ record: true });
  };

  function copyPreview() {
    const worker = getSession();
    const entry = preview;
    if (!worker || !entry) return;
    void copySecret(worker, Promise.resolve(entry.password), 'clipboard.copied', () => generator.open)
      .then(copied => copied && remember(entry, worker))
      .catch(() => message('generator.historyWriteError'));
  }
  copy.onclick = copyPreview;
  bindCopy(result, copyPreview);
  saveButton.onclick = () => {
    const worker = getSession();
    const entry = preview;
    if (!worker || !entry) return;
    void remember(entry, worker).catch(() => {
      if (worker === getSession()) message('generator.historyWriteError');
    });
    void save(entry.password, worker);
  };

  useButton.onclick = () => {
    const worker = getSession();
    const entry = preview;
    if (!worker || !entry || !use) return;
    void remember(entry, worker).catch(() => {
      if (worker === getSession()) message('generator.historyWriteError');
    });
    use(entry.password);
    generator.close();
  };

  function entries() {
    const profileId = getProfileId();
    return profileId ? readGeneratorHistory(profileId) : [];
  }

  function renderHistory(focusId) {
    const rows = entries();
    for (const id of revealed.keys()) {
      if (!rows.some(entry => entry.id === id)) revealed.delete(id);
    }
    el('generator-history-empty').hidden = rows.length > 0;
    el('generator-history-more').disabled = !rows.length;
    const date = new Intl.DateTimeFormat(language(), { dateStyle: 'medium' });
    const time = new Intl.DateTimeFormat(language(), { timeStyle: 'short' });
    historyList.replaceChildren(...rows.map(entry => {
      const value = node('div', revealed.get(entry.id) || HISTORY_MASK, 'generated-history-value');
      value.dir = 'ltr';
      const body = node('div', '', 'generated-history-meta');
      body.append(value, node('time', `${date.format(entry.createdAt)} · ${time.format(entry.createdAt)}`),
        node('small', entry.platform));
      body.querySelector('time').dateTime = new Date(entry.createdAt).toISOString();
      const eye = control(revealed.has(entry.id) ? 'action.hide' : 'action.show', 'eye', () => toggleEntry(entry));
      eye.dataset.entryReveal = entry.id;
      eye.setAttribute('aria-pressed', String(revealed.has(entry.id)));
      const copy = control('generator.copy', 'copy', () => {
        const worker = getSession();
        if (!worker) return;
        void copySecret(worker, readPassword(worker, entry), 'clipboard.copied', () => history.open);
      });
      const remove = control('generator.removeEntry', 'cross', () => {
        deleteGeneratorHistory(getProfileId(), entry.id);
        revealed.delete(entry.id);
        historyRequest++;
        pendingReveal.clear();
        const nextId = rows[rows.findIndex(row => row.id === entry.id) + 1]?.id;
        renderHistory(nextId || '');
      });
      const actions = node('div', '', 'generated-history-actions');
      actions.append(eye, copy, remove);
      const row = node('article', '', 'generated-history-row');
      row.append(body, actions);
      return row;
    }));
    if (focusId !== undefined) {
      const target = [...historyList.querySelectorAll('[data-entry-reveal]')].find(eye => eye.dataset.entryReveal === focusId);
      (target ?? history.querySelector('[data-close]')).focus();
    }
  }

  function readPassword(worker, entry) {
    return worker.call('field', entry.id, entry.envelope, 'password');
  }

  async function toggleEntry(entry) {
    const worker = getSession();
    if (!worker || pendingReveal.has(entry.id)) return;
    if (revealed.has(entry.id)) {
      revealed.delete(entry.id);
      renderHistory(entry.id);
      return;
    }
    const ticket = historyRequest;
    pendingReveal.add(entry.id);
    try {
      const value = await readPassword(worker, entry);
      if (value && worker === getSession() && ticket === historyRequest && history.open) {
        revealed.set(entry.id, value);
        renderHistory(entry.id);
      }
    } catch {
      if (history.open && worker === getSession()) message('error.passwordUnavailable');
    } finally {
      if (ticket === historyRequest) pendingReveal.delete(entry.id);
    }
  }

  function resetHistory() {
    historyRequest++;
    revealed.clear();
    pendingReveal.clear();
    historyList.replaceChildren();
  }

  el('generator-history-open').onclick = () => {
    resetHistory();
    renderHistory();
    history.showModal();
  };
  el('generator-history-more').onclick = () => {
    const all = entries().every(entry => revealed.has(entry.id));
    const key = all ? 'history.hideAll' : 'history.showAll';
    revealAll.lastElementChild.dataset.i18n = key;
    revealAll.lastElementChild.textContent = t(key);
    options.showModal();
  };
  revealAll.onclick = () => {
    options.close();
    const worker = getSession();
    if (!worker) return;
    const rows = entries();
    const ticket = ++historyRequest;
    pendingReveal.clear();
    if (rows.every(entry => revealed.has(entry.id))) {
      revealed.clear();
      renderHistory();
      return;
    }
    void action(null, async () => {
      const values = await Promise.all(rows.map(entry => readPassword(worker, entry)));
      if (worker !== getSession() || !history.open || historyRequest !== ticket) return;
      for (const [index, entry] of rows.entries()) {
        if (values[index]) revealed.set(entry.id, values[index]);
      }
      renderHistory();
    }, el('generator-history-more'));
  };
  el('generator-history-clear').onclick = () => {
    options.close();
    clearConfirm.showModal();
  };
  historyRemove.onclick = () => {
    deleteGeneratorHistory(getProfileId());
    clearConfirm.close();
    resetHistory();
    renderHistory('');
  };

  function reset() {
    request++;
    setPreview();
    resetHistory();
    form.querySelector('.form-message').textContent = '';
  }

  generator.addEventListener('close', () => { if (!generator.open) reset(); });
  history.addEventListener('close', () => { if (!history.open) resetHistory(); });

  return {
    /** With `fill` the page belongs to the form that opened it: a small window on a laptop, whose main button calls `fill`. */
    open(fill) {
      if (generator.open) generator.close(); // It is still under a form that it opened itself.
      use = fill;
      for (const page of [generator, history]) page.toggleAttribute('data-fill', Boolean(fill));
      saveButton.hidden = Boolean(fill);
      useButton.hidden = !fill;
      updateOptions();
      generator.showModal();
      void generate({ record: true });
    },
    reset,
  };
}
