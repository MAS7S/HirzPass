"""What shows between the start of HirzPass and the items, and how long lists show. Run after npm run build:
python3 web/tests/first-screen.py
The Windows part needs a signed-in account: npm run build:emulator, then --windows inside the emulators."""
import json
import os
import sys
import uuid
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

from android_store import STORE
from extension_browser import MASTER, choose_new, confirm_master, no_vault_here, serve

# Notes every screen that is painted, and holds back the answer with the opened items.
WATCH = '''(() => {
    const seen = window.screens = [];
    const shows = query => [...document.querySelectorAll(query)].some(item => item.checkVisibility({ visibilityProperty: true }));
    const look = () => {
        const screen = !document.getElementById('shell') ? '' : shows('#unlock-splash') ? 'start' : shows('#locked')
            ? document.getElementById('shell').classList.contains('unlock-layout') ? 'locked' : 'old page'
            : shows('#vault-empty') ? 'empty vault' : shows('#records .record') ? 'items' : shows('#unlocked') ? 'opening' : '';
        if (screen && screen !== seen.at(-1)) seen.push(screen);
        requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.op === 'list') setTimeout(() => post.call(this, message, ...rest), 500);
        else post.call(this, message, ...rest);
    };
})();'''
ANDROID = '''window.androidBridge = {};
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings','autofillTarget']
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async () => ({supported:true,enabled:true,changes:[]}) };''' + STORE
# The storage of the Windows app. As in store.rs: nothing comes for a state that the page has.
WINDOWS = '''globalThis.isTauri = true;
    const calls = window.calls = [];
    const empty = { revision: 0, data: { vaults: [], records: [], outbox: [] } };
    const file = () => JSON.parse(localStorage.getItem('fixture.store')) ?? empty;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const callbacks = [], listeners = [];
    let using = 0;
    globalThis.__TAURI_INTERNALS__ = { transformCallback: callback => callbacks.push(callback) - 1, async invoke(command, args) {
        if (command === 'plugin:event|listen') return listeners.push(args);
        if (command === 'legacy_available') return false;
        if (command === 'sign_in_google') return TOKEN;
        if (command === 'hello_enroll') return { credentialId: 'C'.repeat(43), protected: [8, 0, 2], secret: Array(32).fill(7) };
        if (command === 'hello_assert') {
            await pause(60); // Windows Hello reads the file itself first, in the same turns as the page.
            calls.push('prompt');
            for (const { event, handler } of listeners) if (event === 'hirz-hello-asks') callbacks[handler]({ event, payload: args.profileId });
            await pause(600);
            calls.push('accepted');
            return Array(32).fill(7);
        }
        if (command === 'read_store') {
            const saved = file();
            if (args?.known === `s${saved.revision}`) return calls.push('same') && null;
            calls.push(args?.whole === false ? 'vaults' : 'everything');
            await pause(args?.whole === false ? 20 : 150);
            const data = args?.whole === false ? { vaults: saved.data.vaults } : saved.data;
            return { stamp: `s${saved.revision}`, revision: saved.revision, data };
        }
        if (command === 'write_store') {
            if (using++) calls.push('two at once');
            try {
                await pause(20);
                if (localStorage.getItem('fixture.busy')) {
                    localStorage.removeItem('fixture.busy');
                    calls.push('busy');
                    throw 'storage.busy';
                }
                if (args.revision !== file().revision) return calls.push('refused') && null;
                calls.push('saved');
                localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
                return { stamp: `s${args.revision + 1}`, revision: args.revision + 1 };
            } finally {
                using--;
            }
        }
        return 1;
    } };'''


def screens(page, last):
    page.wait_for_function('last => window.screens.at(-1) === last', arg=last, timeout=20000)
    return page.evaluate('window.screens.splice(0)')


def create(page):
    """A new vault is empty, and says so only once that is known."""
    choose_new(page)
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.evaluate('window.screens.length = 0')
    page.locator('#unlock-submit').click()
    assert screens(page, 'empty vault')[-2:] == ['opening', 'empty vault']


def fill(page, count):
    names = ['name,url,username,password', *[f'Site {at:03},,user{at}@example.test,fixture-{at}' for at in range(count)]]
    if not page.locator('#profile-settings').is_visible():  # On a laptop, the gear is on every page.
        page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#settings-import').click()
    page.locator('#import-passwords-file').set_input_files(
        {'name': 'passwords.csv', 'mimeType': 'text/csv', 'buffer': '\n'.join(names).encode()})
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-dialog')).to_be_hidden(timeout=30000)
    page.locator('#security-settings [data-close]').click()


def unlock(page):
    page.locator('#master').fill(MASTER)
    page.evaluate('window.screens.length = 0')
    page.locator('#unlock-submit').click()
    seen = screens(page, 'items')
    assert seen[-2:] == ['opening', 'items'] and not {'old page', 'empty vault'} & set(seen), seen


def long_list(page, wide):
    """Only the rows near the screen are laid out, and Back returns to the same one, with large text too."""
    drawn = """() => [...document.querySelectorAll('#records .record')].filter(row => row.firstElementChild
        .checkVisibility({ contentVisibilityAuto: true })).length"""
    assert 5 < page.evaluate(drawn) < 60, page.evaluate(drawn)
    if wide:
        # The background of a row is wider than the row.
        row = page.locator('#records .record').nth(1)
        row.hover()
        assert row.evaluate("""row => parseFloat(getComputedStyle(row).overflowClipMargin)
            >= -parseFloat(getComputedStyle(row, '::before').insetInlineEnd)""")
    top = """() => { const row = [...document.querySelectorAll('#records .record')].find(row => row.getBoundingClientRect().bottom > 200);
        return [row.textContent, Math.round(row.getBoundingClientRect().top)]; }"""
    def scroll():
        page.mouse.move(300, 500)
        for _ in range(6):
            page.mouse.wheel(0, 600)
            page.wait_for_timeout(80)
        page.wait_for_timeout(200)
        before = page.evaluate(top)
        assert 'Site 000' not in before[0], before
        return before

    # The list is made again after every change and every sync, and stays where it is.
    for text in ('100%', '130%', '200%'):
        page.evaluate('text => { document.documentElement.style.fontSize = text; }', text)
        before = scroll()
        page.evaluate("""() => [...document.querySelectorAll('#records .record')]
            .find(row => row.getBoundingClientRect().top > 400).querySelector('.more-item').click()""")
        page.get_by_role('button', name='Move to Trash', exact=True).click()
        page.locator('#remove').get_by_role('button', name='Move to Trash').click()
        expect(page.locator('#remove')).to_be_hidden()
        page.wait_for_timeout(400)
        after = page.evaluate(top)
        assert after[0] == before[0] and abs(after[1] - before[1]) < 3, (text, before, after)
        page.evaluate("() => { document.scrollingElement.scrollTo(0, 0); document.getElementById('main').scrollTo(0, 0); }")
    if wide:
        page.evaluate("document.documentElement.style.fontSize = ''")
        return
    for text in ('100%', '200%'):
        page.evaluate('text => { document.documentElement.style.fontSize = text; }', text)
        page.locator('[data-tab=browse]:visible').click()
        page.locator('#browse-panel').get_by_role('button', name='Passwords').first.click()
        before = scroll()
        page.evaluate("""() => [...document.querySelectorAll('#records .record-open')]
            .find(row => row.getBoundingClientRect().top > 300).click()""")
        expect(page.locator('#note-view')).to_be_visible()
        page.go_back()
        expect(page.locator('#note-view')).to_be_hidden()
        page.wait_for_timeout(200)
        assert page.evaluate(top) == before, (text, before, page.evaluate(top))
        page.go_back()
        page.locator('[data-tab=home]:visible').click()
    page.evaluate("document.documentElement.style.fontSize = ''")


def remove_first(page):
    page.locator('#records .record').first.hover()
    page.locator('#records .more-item').first.click()
    page.get_by_role('button', name='Move to Trash', exact=True).click()
    page.locator('#remove').get_by_role('button', name='Move to Trash').click()


def windows_storage(page):
    """Windows Hello is asked for before the large part of the file is read, and nothing is read twice."""
    page.reload()
    seen = screens(page, 'items')
    assert not {'old page', 'empty vault'} & set(seen), seen
    calls = page.evaluate('window.calls')
    assert 'everything' not in calls[:calls.index('prompt')], calls
    assert calls.count('everything') == 1, calls
    page.wait_for_timeout(1500)

    # Coming back to the window checks the account again, and a change of another window is still seen.
    page.evaluate("""() => { window.calls.length = 0; window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); }""")
    page.wait_for_timeout(1500)
    calls = page.evaluate('window.calls')
    assert not {'everything', 'saved', 'two at once'} & set(calls), calls

    # A save waits for another window, and changes only a file that nobody else changed.
    page.evaluate("localStorage.setItem('fixture.busy', 'yes')")
    remove_first(page)
    page.wait_for_function("window.calls.includes('saved')")
    calls = page.evaluate('window.calls')
    assert calls.index('busy') < calls.index('saved') and 'two at once' not in calls, calls
    page.evaluate("""() => { const file = JSON.parse(localStorage.getItem('fixture.store')); file.revision += 5;
        file.data.vaults[0].fixture = 'kept'; localStorage.setItem('fixture.store', JSON.stringify(file)); window.calls.length = 0; }""")
    remove_first(page)
    page.wait_for_function("window.calls.includes('saved')")
    assert page.evaluate("JSON.parse(localStorage.getItem('fixture.store')).data.vaults[0].fixture") == 'kept'


def run(page, platform):
    errors = []
    page.set_default_timeout(10000)
    page.on('pageerror', lambda error: errors.append(str(error)))
    create(page)
    fill(page, 120)
    if platform == 'windows':
        page.locator('#profile-settings').click()
        page.locator('#biometric-switch').click()
        confirm_master(page, MASTER)
        expect(page.locator('#biometric-switch')).to_be_checked(timeout=20000)
        windows_storage(page)
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#profile-lock').click()
    else:
        page.reload()
    unlock(page)
    long_list(page, platform == 'windows')
    assert page.locator('.vault-art').count() == 0
    assert not errors, errors
    print(f'First screen on {platform}: no old page, no false empty vault, and long lists passed', flush=True)


def open_windows(browser, url):
    email = f'first-{uuid.uuid4().hex[:8]}@example.test'
    token = json.dumps({'sub': email, 'email': email, 'email_verified': True})
    request = Request(
        f'http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}',
        json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
        headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'}, method='PATCH')
    with urlopen(request, timeout=10) as response:
        assert response.status == 200
    page = browser.new_context(viewport={'width': 1300, 'height': 760}).new_page()
    page.add_init_script(WINDOWS.replace('TOKEN', json.dumps(token)))
    page.add_init_script(WATCH)
    page.goto(url)
    page.locator('#google-sign-in').click()
    expect(page).to_have_url(url, timeout=20000)
    no_vault_here(page)
    return page


windows = '--windows' in sys.argv
with serve('dist-emulator' if windows else 'dist') as address, sync_playwright() as runner:
    chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
    if windows:
        run(open_windows(chromium, address), 'windows')
    else:
        for name, app in (('web', ''), ('android', ANDROID)):
            phone = chromium.new_context(viewport={'width': 390, 'height': 844}).new_page()
            phone.add_init_script(app + WATCH)
            phone.goto(address)
            run(phone, name)
    chromium.close()
