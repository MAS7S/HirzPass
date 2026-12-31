"""The unlock screen while something else, such as another password manager, holds the request for the fingerprint, and
while the server does not answer. In the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/passkey-wait.py [web] [android] [windows]
"""
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import Device
from extension_browser import MASTER, PROJECT, call, create_user, serve

# `fixture.hold`: a request gets no answer until the test gives it, and does not end when the page stops it.
# `fixture.silent`: the server gets every request only after `answerNow()`.
HOLD = '''(() => {
    const asked = window.asked = [];
    const hold = answer => localStorage.getItem('fixture.hold')
        ? new Promise((resolve, reject) => asked.push(() => answer().then(resolve, reject))) : answer();
    const wrap = (target, name, held) => {
        const real = target?.[name]?.bind(target);
        if (real) target[name] = (...args) => held(...args) ? hold(async () => real(...args)) : real(...args);
    };
    if (globalThis.isTauri) wrap(globalThis.__TAURI_INTERNALS__, 'invoke', command => ['hello_assert', 'hello_enroll'].includes(command));
    else if (window.Capacitor?.nativePromise) wrap(window.Capacitor, 'nativePromise', (_plugin, method) => method === 'vaultUnlock');
    else {
        const { get, create } = navigator.credentials;
        for (const [name, real] of Object.entries({ get, create })) {
            navigator.credentials[name] = options => {
                if (!localStorage.getItem('fixture.hold')) return real.call(navigator.credentials, options);
                window.signal = options.signal;
                return hold(() => real.call(navigator.credentials, { ...options, signal: undefined }));
            };
        }
    }
    let answerNow;
    const released = new Promise(resolve => { answerNow = resolve; });
    window.answerNow = answerNow;
    if (!localStorage.getItem('fixture.silent')) return;
    const server = address => /:(9099|8187)/.test(String(address?.url ?? address));
    const realFetch = window.fetch.bind(window);
    window.fetch = async (...args) => { if (server(args[0])) await released; return realFetch(...args); };
    const { open, send } = XMLHttpRequest.prototype;
    XMLHttpRequest.prototype.open = function (method, address, ...rest) { this.waits = server(address); return open.call(this, method, address, ...rest); };
    XMLHttpRequest.prototype.send = function (body) { if (this.waits) void released.then(() => send.call(this, body)); else send.call(this, body); };
})();'''


def fixture(page, name, on=True):
    page.evaluate("([name, on]) => on ? localStorage.setItem('fixture.' + name, '1') : localStorage.removeItem('fixture.' + name)", [name, on])


def asked(page, count):
    page.wait_for_function('count => window.asked.length === count', arg=count, timeout=20000)


def answer(page, number):
    """The fingerprint is accepted, for the request with this number."""
    page.evaluate('at => { window.asked[at](); }', number - 1)
    page.wait_for_timeout(700)


def waiting(page, waits=True):
    """The password can be typed, and one button ends the request or asks again. Nothing of the vault shows."""
    expect(page.locator('#unlock-splash')).to_be_hidden(timeout=5000)
    expect(page.locator('#master')).to_be_visible()
    expect(page.locator('#unlock-submit')).to_be_enabled()
    expect(page.locator('#passkey-unlock')).to_be_enabled()
    expect(page.locator('#passkey-unlock')).to_have_text('Cancel fingerprint' if waits else 'Use fingerprint')
    assert page.evaluate("document.elementFromPoint(...(({ x, y, width, height }) => [x + width / 3, y + height / 2])"
                         "(document.getElementById('master').getBoundingClientRect())).closest('#unlock-form') !== null")
    locked(page)


def locked(page):
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    expect(page.locator('#unlocked')).to_be_hidden()
    assert page.locator('#records .record').count() == 0
    assert 'First login' not in page.locator('body').inner_text()


def leave(page):
    """The user goes to another app and comes back."""
    page.evaluate('''() => {
        const show = hidden => { Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
            document.dispatchEvent(new Event('visibilitychange')); };
        if (globalThis.isTauri) window.fixtureEmit('hirz-left');
        show(true);
        setTimeout(() => show(false), 200);
    }''')
    page.wait_for_timeout(500)


def windows_locks(device):
    """Windows locks while the prompt is open and while the password is being checked: nothing opens behind it."""
    page = device.page
    fixture(page, 'hold')
    lock(page)
    before = page.evaluate('window.asked.length')
    page.locator('#passkey-unlock').click()
    asked(page, before + 1)
    page.evaluate("window.fixtureEmit('hirz-session-lock')")
    answer(page, before + 1)
    locked(page)
    page.evaluate("window.fixtureEmit('hirz-session-unlock')")
    page.locator('#master').fill(MASTER)
    page.evaluate("() => { document.getElementById('unlock-submit').click(); window.fixtureEmit('hirz-session-lock'); }")
    page.wait_for_timeout(3000)
    locked(page)
    page.evaluate("window.fixtureEmit('hirz-session-unlock')")
    device.unlock(MASTER)


def lock(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    locked(page)


def request_without_answer(device):
    page = device.page
    fixture(page, 'hold')
    page.reload()
    asked(page, 1)
    waiting(page)

    # The password opens the vault meanwhile. The old request then changes nothing, and does not keep the vault open.
    device.unlock(MASTER)
    expect(page.locator('#records')).to_contain_text('First login')
    leave(page)
    locked(page)
    answer(page, 1)
    locked(page)

    # Cancel ends it at once, and the same button asks again. Only the answer to the open request counts.
    page.reload()
    asked(page, 1)
    waiting(page)
    page.locator('#passkey-unlock').click()
    waiting(page, False)
    if device.platform == 'web':
        assert page.evaluate('window.signal.aborted')
    page.locator('#passkey-unlock').click()
    asked(page, 2)
    waiting(page)
    answer(page, 1)
    waiting(page)
    expect(page.locator('#notice')).to_be_hidden()
    answer(page, 2)
    device.unlocked()
    expect(page.locator('#records')).to_contain_text('First login')

    # A wrong password leaves the request open.
    lock(page)
    page.locator('#passkey-unlock').click()
    asked(page, 3)
    page.locator('#master').fill('Not the right passphrase')
    page.locator('#unlock-submit').click()
    expect(page.locator('#notice')).to_be_visible(timeout=20000)
    waiting(page)
    answer(page, 3)
    device.unlocked()


def setup_without_answer(device):
    """Turning quick unlock on waits for the same kind of answer."""
    page = device.page
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#biometric-switch').click()
    expect(page.locator('#biometric-switch')).not_to_be_checked()
    before = page.evaluate('window.asked.length')
    page.locator('#biometric-switch').click()
    page.locator('#master-prompt [name=password]').fill(MASTER)
    page.locator('#master-prompt [type=submit]').click()
    asked(page, before + 1)
    page.locator('#security-settings [data-close]').first.click()
    answer(page, before + 1)
    page.locator('#profile-settings').click()
    expect(page.locator('#biometric-switch')).not_to_be_checked()
    fixture(page, 'hold', False)
    page.locator('#biometric-switch').click()
    page.locator('#master-prompt [name=password]').fill(MASTER)
    page.locator('#master-prompt [type=submit]').click()
    expect(page.locator('#biometric-switch')).to_be_checked(timeout=20000)
    page.locator('#security-settings [data-close]').first.click()


def server_without_answer(device, uid, email):
    """The approval saved here is enough to open the vault of this account. A refusal locks it again."""
    page = device.page
    fixture(page, 'hold')
    fixture(page, 'silent')
    page.reload()
    asked(page, 1)
    waiting(page)
    # What needs the account waits for the server.
    for part in ('#vault-more', '#new-vault', '#import', '#lock-forget', '#lock-logout'):
        assert page.locator(part).evaluate('item => item.inert'), part
    # Switch account and Back return here, not to the sign-in page.
    page.locator('#accounts-open').click()
    expect(page.locator('#accounts-title')).to_be_visible()
    page.locator('#accounts-back').click()
    waiting(page, False)
    assert page.url == device.url
    page.locator('#passkey-unlock').click()
    asked(page, 2)
    answer(page, 2)
    device.unlocked()
    lock(page)
    device.unlock(MASTER)
    expect(page.locator('#records')).to_contain_text('First login')
    page.evaluate('window.answerNow()')
    page.wait_for_timeout(2500)
    device.unlocked()
    lock(page)
    assert not page.locator('#vault-more').evaluate('item => item.inert')

    # While the user types, the answer of the server changes nothing on the page.
    page.reload()
    waiting(page)
    page.locator('#master').press_sequentially(MASTER[:9])
    page.evaluate('window.answerNow()')
    page.wait_for_function("() => !document.getElementById('vault-more').inert", timeout=20000)
    page.keyboard.type(MASTER[9:])
    page.keyboard.press('Enter')
    device.unlocked()

    # Another account's vault never shows because of the approval of this one.
    page.reload()
    waiting(page)
    approval = page.evaluate("Object.keys(localStorage).find(key => key.includes('approval.'))")
    page.evaluate("key => localStorage.setItem(key, 'somebody-else')", approval)
    page.reload()
    page.wait_for_timeout(1500)
    expect(page.locator('#unlock-splash')).to_be_visible()
    expect(page.locator('#master')).to_be_hidden()
    page.evaluate('([key, uid]) => localStorage.setItem(key, uid)', [approval, uid])

    page.reload()
    waiting(page)
    device.unlock(MASTER)
    lock(page)
    refuse(email)
    # The refusal comes while the password is being checked, or just after.
    page.locator('#master').fill(MASTER)
    page.locator('#unlock-submit').click()
    page.evaluate('window.answerNow()')
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    fixture(page, 'hold', False)
    page.goto(device.url)
    page.wait_for_timeout(1500)
    expect(page.locator('#master')).to_be_hidden()
    expect(page.locator('#unlocked')).to_be_hidden()


def refuse(email):
    address = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/{email}'
    call(address, {'fields': {'active': {'booleanValue': False}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}},
         method='PATCH', owner=True)


def run(browser, url, platform):
    device = Device(browser, url, platform)
    device.context.add_init_script(HOLD)
    email = f'wait-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device.sign_in_first(email)
    device.create_vault(MASTER)
    device.save('First login')
    device.settings('dark', '15', MASTER)
    device.page.locator('#profile-settings').click()
    if not device.page.locator('#lock-on-hide').is_checked():
        device.page.locator('#lock-on-hide').click()
    device.page.locator('#security-settings [data-close]').first.click()
    request_without_answer(device)
    setup_without_answer(device)
    if platform == 'windows':
        windows_locks(device)
    server_without_answer(device, uid, email)
    assert not device.errors, device.errors
    device.context.close()
    print(f'Unlock on {platform}: a request and a server without an answer, cancel, retry and late answers passed', flush=True)


with serve('dist-emulator') as address, sync_playwright() as runner:
    chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
    for name in [item for item in sys.argv[1:] if item in ('web', 'android', 'windows')] or ('web', 'android', 'windows'):
        run(chromium, address, name)
    chromium.close()
