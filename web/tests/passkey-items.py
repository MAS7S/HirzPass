"""Passkeys that Android saved outside the app, where they are listed, and the phone's own menu in text fields.
Run after npm run build: python3 web/tests/passkey-items.py"""
import os
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from android_store import STORE

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'
# Android opens what waits only after its own check (`authorized`). A new snapshot ends that, and takes away what the vault has.
# PasskeyStorageTest.kt checks the same rules in the real code.
ANDROID = '''window.androidBridge = {};
    const phone = change => {
        const state = { waiting: [], authorized: false, asked: 0, allow: true, rows: [], ...JSON.parse(localStorage.getItem('fixture.phone') || '{}') };
        const answer = change(state);
        localStorage.setItem('fixture.phone', JSON.stringify(state));
        return answer;
    };
    window.phone = phone;
    const answers = {
        autofillWaiting: () => ({ waiting: phone(state => state.waiting.length > 0) }),
        autofillPending: ({ token }) => phone(state => {
            if (token) state.waiting = state.waiting.filter(change => change.token !== token);
            if (!state.waiting.length) return { changes: [] };
            if (!state.authorized) throw Object.assign(new Error('Pending changes unavailable'), { code: 'AUTH_REQUIRED' });
            return { changes: state.waiting };
        }),
        autofillAuthorize: () => {
            if (!phone(state => { state.asked++; return state.authorized = state.allow; })) throw new Error('cancelled');
            return {};
        },
        autofillSuggestions: ({ rows, records }) => phone(state => {
            state.authorized = false;
            if (!records) return {};
            state.rows = rows;
            const stored = new Set(records.filter(record => record.siteKey).map(record => record.id));
            state.waiting = state.waiting.filter(change => !stored.has(change.recordId));
            return {};
        }),
    };
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','clearClipboard','removeListener','keyboardSettings','autofillTarget','lockFillMemory',
         'keepAutofillSnapshot','copySecret', ...Object.keys(answers)]
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: (plugin, method, options, callback) => {
            if (method === 'addListener') (window.listeners ??= {})[options.eventName] = callback;
            return 'fixture-listener';
        },
        nativePromise: async (plugin, method, options) => answers[method] ? answers[method](options) : {supported:true,enabled:true} };''' + STORE
# A long press on a phone asks the page first. Any listener that refuses hides the menu with Paste.
BLOCKED = '''() => [...document.querySelectorAll('input, textarea')]
    .filter(field => !['checkbox', 'radio', 'file', 'hidden', 'range'].includes(field.type) && !field.readOnly)
    .filter(field => !field.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch' }))
        || getComputedStyle(field).userSelect === 'none')
    .map(field => field.id || field.name)'''


def wait_for(page, titles):
    """Every item once on Home, whatever its kind."""
    page.locator('[data-tab=home]:visible, #vault-kinds button:visible').first.click()
    expect(page.locator('#records .record-open')).to_have_count(len(titles), timeout=10000)
    for title in titles:
        expect(page.locator('#records .record-open').filter(has_text=title)).to_have_count(1)


def section(page, name, titles):
    if page.locator('#vault-kinds').is_visible():
        page.locator(f'#vault-kinds [data-kind={name}]').click()
    else:
        page.locator('[data-tab=browse]:visible').click()
        page.get_by_role('button', name={'password': 'Passwords', 'passkey': 'Passkeys'}[name], exact=True).click()
    expect(page.locator('#records .record-open')).to_have_count(len(titles))
    for title in titles:
        expect(page.locator('#records .record-open').filter(has_text=title)).to_have_count(1)


def save_outside(page, name):
    page.evaluate('''name => {
        const text = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        const random = () => text(crypto.getRandomValues(new Uint8Array(32)));
        const recordId = [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        phone(state => state.waiting.push({ token: 'passkey.' + recordId, recordId, account: { type: 'password', title: name,
            username: name, password: '', url: 'https://example.org', modifiedAt: Date.now(),
            siteKey: { rp: 'example.org', id: random(), handle: random(), alg: -7, scalar: random(), createdAt: Date.now() } } }));
    }''', name)


def unlock(page, create=False):
    page.locator('#master').fill(MASTER)
    if create:
        page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)


def lock(page):
    page.evaluate("document.getElementById('profile-lock').click()")
    expect(page.locator('#unlocked')).to_be_hidden()


def phone(page, script='state => state'):
    return page.evaluate(f'() => phone({script})')


def run(browser, url, width):
    context = browser.new_context(viewport={'width': width, 'height': 844}, has_touch=True)
    context.add_init_script(ANDROID)
    page = context.new_page()
    page.goto(url)
    assert page.evaluate(BLOCKED) == []
    unlock(page, create=True)

    # Saved while the vault was locked, and the Master Password opens it much later.
    lock(page)
    save_outside(page, 'Late')
    unlock(page)
    wait_for(page, ['Late'])
    page.wait_for_function('() => phone(state => !state.waiting.length && state.rows.length === 1)')
    assert phone(page)['asked'] == 1
    assert phone(page)['rows'][0]['siteKey']['createdAt'] > 0

    # Refused: nothing changes and it asks once. It still waits, and the next unlock takes it, once.
    phone(page, 'state => { state.allow = false; }')
    lock(page)
    save_outside(page, 'Second')
    unlock(page)
    page.wait_for_function('() => phone(state => state.asked === 2)')
    wait_for(page, ['Late'])
    assert len(phone(page)['waiting']) == 1
    phone(page, 'state => { state.allow = true; }')
    lock(page)
    unlock(page)
    wait_for(page, ['Late', 'Second'])

    # The vault stays open behind the browser, and the check in the browser was moments ago.
    save_outside(page, 'Open')
    phone(page, 'state => { state.authorized = true; }')
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    wait_for(page, ['Late', 'Open', 'Second'])
    assert phone(page)['asked'] == 3

    # The website saves one while the open vault is behind the browser. Nobody touches the app, and nothing asks.
    save_outside(page, 'Behind')
    page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, value: true })")
    page.evaluate("listeners.passkeySaved({})")
    page.wait_for_timeout(500)
    assert phone(page)['asked'] == 3 and len(phone(page)['waiting']) == 1
    phone(page, 'state => { state.authorized = true; }')
    page.evaluate("listeners.passkeySaved({})")
    page.wait_for_function('() => phone(state => !state.waiting.length)')
    page.evaluate("delete document.hidden")
    wait_for(page, ['Behind', 'Late', 'Open', 'Second'])

    # Another window of the app took the passkey into the vault. The open one shows it as soon as it is back.
    other = context.new_page()
    other.goto(url)
    save_outside(other, 'Window')
    phone(other, 'state => { state.authorized = true; }')
    unlock(other)
    wait_for(other, ['Behind', 'Late', 'Open', 'Second', 'Window'])
    other.close()
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    wait_for(page, ['Behind', 'Late', 'Open', 'Second', 'Window'])
    assert not phone(page)['waiting']

    # Only a passkey: Passkeys. With a password as well: both.
    everything = ['Behind', 'Late', 'Open', 'Second', 'Window']
    section(page, 'passkey', everything)
    section(page, 'password', [])
    section(page, 'passkey', everything)
    page.locator('#records article').filter(has_text='Late').locator('.more-item').click()
    page.get_by_role('button', name='Edit', exact=True).click()
    assert page.evaluate(BLOCKED) == []
    page.locator('#editor-add-website').click()
    title = page.locator('#editor [name=title]')
    box = title.bounding_box()
    touch = context.new_cdp_session(page)
    touch.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': box['x'] + 40, 'y': box['y'] + box['height'] / 2}]})
    page.wait_for_timeout(900)
    touch.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    expect(page.locator('#notice')).not_to_contain_text(re.compile('copied', re.I))
    page.locator('#editor [name=password]').fill('made-up-password')
    page.locator('#editor-save').click()
    expect(page.locator('#editor')).to_be_hidden()
    section(page, 'passkey', everything)
    section(page, 'password', ['Late'])
    wait_for(page, everything)

    # Logins that Android saved on a web page inside an app: they know the website, and only the one of the app itself is linked.
    lock(page)
    phone(page, """state => {
        state.authorized = false;
        const login = (id, more) => ({ token: `pending.${id}`, username: 'me', password: 'made-up', pkg: 'org.example.app', browser: false, ...more });
        state.waiting = [login('0c9d1c8e-4c5f-4a75-9d0c-111111111111', { page: 'shop.example' }),
            login('0c9d1c8e-4c5f-4a75-9d0c-222222222222', { host: 'app.example', page: 'login.app.example', signature: 'signed' }),
            login('0c9d1c8e-4c5f-4a75-9d0c-333333333333', { signature: 'signed' })];
    }""")
    unlock(page)
    wait_for(page, everything + ['shop.example', 'app.example', 'org.example.app'])
    saved = {row['title']: (row['hosts'], row['apps']) for row in phone(page)['rows']}
    app = [{'pkg': 'org.example.app', 'signature': 'signed'}]
    assert saved['shop.example'] == (['shop.example'], []), saved
    assert saved['app.example'] == (['login.app.example'], app), saved
    assert saved['org.example.app'] == ([], app), saved
    context.close()


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def main():
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT / 'dist')))
    Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://localhost:{server.server_port}'
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH'))
        for width in (390, 1300):
            run(browser, url, width)
            print(f'Passkey items at {width} px: OK')
        browser.close()
    server.shutdown()


if __name__ == '__main__':
    main()
