"""The popup and the full view of the browser extension are the pages of the app. They share one open vault, one lock state
and one fingerprint unlock, and everything is finished inside the page where it began.

Run with the Firebase emulators, after `npm run build:emulator` and `npm run build:extension:emulator`:
python3 web/tests/extension-unlock.py
"""
import json
import re
import tempfile
import time
import traceback

from playwright.sync_api import expect, sync_playwright

from extension_browser import MASTER, PASSWORD, ExtensionBrowser, create_account

FIXTURE = 'Extension fixture'
# The browser stops an idle extension worker after 30 seconds.
IDLE_SECONDS = 40
AUTHENTICATOR = {
    'protocol': 'ctap2', 'ctap2Version': 'ctap2_1', 'transport': 'internal', 'hasResidentKey': True,
    'hasUserVerification': True, 'hasPrf': True, 'isUserVerified': True, 'automaticPresenceSimulation': True,
}
COUNT_PROMPTS = '''(() => {
  if (!navigator.credentials) return;
  const get = navigator.credentials.get.bind(navigator.credentials);
  window.prompts = 0;
  window.cancel = false; // The person closes the prompt.
  navigator.credentials.get = async (...args) => {
    window.prompts++;
    if (window.hold) await new Promise(resolve => { window.accept = resolve; });
    if (window.cancel) throw new DOMException('', 'NotAllowedError');
    return get(...args);
  };
})();'''
# In every other tab the person closes the prompt, or leaves it open. No real prompt of this computer may appear.
NO_READER = '''(() => {
  if (!navigator.credentials) return;
  window.leaveOpen = false;
  navigator.credentials.get = async () => {
    if (window.leaveOpen) await new Promise(() => {});
    throw new DOMException('', 'NotAllowedError');
  };
})();'''
AUTO_LOCK = "chrome.alarms.get('hirz-autolock').then(alarm => alarm?.scheduledTime ?? 0)"
# The time runs out for real: the browser fires the same alarm, only sooner.
TIME_OUT = "chrome.alarms.create('hirz-autolock', { when: Date.now() + 200 })"
# Stands in for the HirzPass Windows app, which answers only after Windows Hello has verified the person.
WINDOWS_HELLO = '''() => {
  const secrets = new Map();
  globalThis.hello = { verified: true, prompts: 0 };
  const answer = message => {
    if (message.action === 'ping') return { ok: true, available: true };
    if (message.action === 'enroll') return secrets.set(message.vaultId, message.secret) && { ok: true };
    if (message.action !== 'unlock') return { ok: true };
    hello.prompts++;
    return hello.verified ? { ok: true, secret: secrets.get(message.vaultId) } : { ok: false, errorKey: 'passkey.windowsCanceled' };
  };
  chrome.runtime.connectNative = () => {
    let listener;
    return {
      onMessage: { addListener: next => { listener = next; } }, onDisconnect: { addListener() {} }, disconnect() {},
      postMessage: message => setTimeout(async () => {
        const reply = answer(message);
        if (message.action === 'unlock' && hello.hold) await new Promise(resolve => { hello.accept = resolve; });
        listener(reply);
      }, 50),
    };
  };
  chrome.runtime.sendNativeMessage = async (_host, message) => answer(message);
}'''


def sign_in(page, email):
    """The pages are those of the app, so signing in and choosing the vault are too."""
    page.locator('#email-sign-in [name=email]').fill(email)
    page.locator('#email-sign-in [name=password]').fill(PASSWORD)
    page.locator('#email-sign-in [value=login]').click()
    page.locator('#choose-download').click(timeout=20000)
    expect(page.locator('#master')).to_be_visible(timeout=20000)


def unlock(page):
    page.locator('#master').fill(MASTER)
    page.locator('#master').press('Enter')


def lock(page):
    """Lock app, in the menu of the account."""
    page.locator('#laptop-account, .bottom-bar [data-tab=profile]').filter(visible=True).click()
    page.locator('#profile-lock').click()


def prompted(page, times):
    end = time.monotonic() + 10
    while page.evaluate('prompts') != times:
        assert time.monotonic() < end, 'The prompt did not appear'
        page.wait_for_timeout(50)


class Extension:
    def __init__(self, browser, context, email):
        self.browser, self.context, self.email = browser, context, email
        self.log = []  # What the extension itself wrote.
        self.console = []  # The same and the messages of the browser.
        # The only tab with a fingerprint reader. It shows the popup or the full view.
        self.finger = context.new_page()
        context.on('page', lambda page: page.add_init_script(NO_READER))
        self.finger.on('console', lambda message: self.console.append(message.text))
        self.finger.add_init_script(COUNT_PROMPTS)
        self.reader = context.new_cdp_session(self.finger)
        self.reader.on('Runtime.consoleAPICalled', lambda call: self.log.append(
            ' '.join(str(part.get('value', part.get('description'))) for part in call['args'])))
        self.reader.send('Runtime.enable')
        self.reader.send('WebAuthn.enable')
        self.reader_id = self.reader.send('WebAuthn.addVirtualAuthenticator', {'options': AUTHENTICATOR})['authenticatorId']

    @property
    def worker(self):
        return self.browser.find_worker(self.context)

    def verify(self, verified):
        """Whether the reader says that it verified the person. Without that nothing may open."""
        self.reader.send('WebAuthn.setResponseOverrideBits', {'authenticatorId': self.reader_id, 'isBadUV': not verified})

    def open(self, name, size, page):
        page = page or self.context.new_page()
        page.set_viewport_size(size)
        page.add_locator_handler(page.locator('#recovery-reset-dialog'), lambda: page.locator('#recovery-later').click())
        page.goto(self.browser.url(name))
        return page

    def popup(self, page=None):
        return self.open('popup.html', {'width': 380, 'height': 600}, page)

    def full(self, page=None):
        return self.open('vault.html', {'width': 1400, 'height': 800}, page)

    def reset(self, *, unlocked):
        for page in self.context.pages:
            if page != self.finger:
                page.close()
        self.verify(True)
        page = self.popup()  # This tab has no reader, so nothing opens the vault by itself.
        shell = page.locator('#shell')
        expect(page.locator('#master, .bottom-bar').filter(visible=True).first).to_be_visible(timeout=10000)
        if shell.get_attribute('data-view') == 'unlocked':
            lock(page)
        expect(page.locator('#master')).to_be_visible()
        if unlocked:
            unlock(page)
            expect(shell).to_have_attribute('data-view', 'unlocked', timeout=20000)
        self.finger.goto('about:blank')
        page.close()


def locked(page):
    """The page asks to unlock and nothing of the vault is left in it."""
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    expect(page.locator('#master')).to_be_visible()
    assert FIXTURE not in page.locator('body').text_content(), 'The locked page still holds vault content'


def unlocked(page, timeout=5000):
    expect(page.locator('#shell')).to_have_attribute('data-view', 'unlocked', timeout=timeout)
    expect(page.locator('#records')).to_contain_text(FIXTURE)


def full_view_opens_unlocked(ext):
    ext.reset(unlocked=True)
    popup = ext.popup()
    unlocked(popup)
    with ext.context.expect_page() as opened:
        popup.locator('#full-screen').click()
    unlocked(opened.value)


def popup_opens_unlocked(ext):
    ext.reset(unlocked=False)
    full = ext.full()
    unlock(full)
    unlocked(full, 20000)
    unlocked(ext.popup())


def unlocking_one_unlocks_the_other(ext):
    ext.reset(unlocked=False)
    full, popup = ext.full(), ext.popup()
    locked(full)
    unlock(popup)
    unlocked(popup, 20000)
    unlocked(full)


def lock_in_popup_locks_full_view(ext):
    ext.reset(unlocked=True)
    full, popup = ext.full(), ext.popup()
    unlocked(full)
    lock(popup)
    locked(popup)
    locked(full)


def lock_in_full_view_locks_popup(ext):
    ext.reset(unlocked=True)
    popup, full = ext.popup(), ext.full()
    unlocked(popup)
    unlocked(full)
    lock(full)
    locked(full)
    locked(popup)


def timeout_locks_both(ext):
    ext.reset(unlocked=True)
    popup, full = ext.popup(), ext.full()
    unlocked(popup)
    unlocked(full)
    ext.worker.evaluate(TIME_OUT)
    locked(full)
    locked(popup)


def opening_does_not_extend_the_time(ext):
    ext.reset(unlocked=True)
    before = ext.worker.evaluate(AUTO_LOCK)
    assert before
    time.sleep(1)
    full = ext.full()
    unlocked(full)
    full.wait_for_timeout(500)
    assert ext.worker.evaluate(AUTO_LOCK) == before, 'Opening the full view moved the auto-lock time'
    # Using it does count, exactly as in the popup.
    full.locator('#laptop-generator').click()
    full.wait_for_timeout(500)
    assert ext.worker.evaluate(AUTO_LOCK) > before, 'Using the full view did not count as activity'


def fingerprint_opens(ext):
    for open_page in ext.popup, ext.full:
        ext.reset(unlocked=False)
        # Opened while locked: it asks by itself, once.
        page = open_page(ext.finger)
        unlocked(page, 10000)
        assert page.evaluate('prompts') == 1
        # After "Lock" it waits for the button.
        lock(page)
        locked(page)
        page.mouse.move(20, 20)
        page.mouse.move(60, 60)
        page.wait_for_timeout(500)
        assert page.evaluate('prompts') == 1, 'It asked for the fingerprint right after Lock'
        page.locator('#passkey-unlock').click()
        unlocked(page, 10000)
        assert page.evaluate('prompts') == 2


def cancel_then_retry(ext):
    for open_page in ext.popup, ext.full:
        ext.reset(unlocked=True)
        page = open_page(ext.finger)
        unlocked(page)
        ext.worker.evaluate(TIME_OUT)
        locked(page)
        page.evaluate('cancel = true')
        button = page.locator('#passkey-unlock')
        button.click()
        prompted(page, 1)
        # Cancelled: nothing asks again, and both ways to unlock are still there.
        for step in range(3):
            page.mouse.move(60 + step, 60)
            page.evaluate("window.dispatchEvent(new Event('focus'))")
        page.wait_for_timeout(500)
        locked(page)
        assert page.evaluate('prompts') == 1, 'The cancelled prompt came back by itself'
        expect(button).to_be_enabled()
        expect(page.locator('#master')).to_be_enabled()
        page.evaluate('cancel = false')
        ext.verify(False)
        button.click()
        prompted(page, 2)
        page.wait_for_timeout(700)
        locked(page)
        ext.verify(True)
        button.click()
        unlocked(page, 10000)


def password_works_while_the_prompt_is_open(ext):
    ext.reset(unlocked=True)
    full = ext.full()
    unlocked(full)
    full.evaluate('leaveOpen = true')
    ext.worker.evaluate(TIME_OUT)
    locked(full)
    full.locator('#passkey-unlock').click()
    full.wait_for_timeout(300)
    unlock(full)
    unlocked(full, 20000)


def password_and_fingerprint_at_once(ext):
    """Whichever comes second changes nothing. Above all it does not lock the vault that the first one opened."""
    ext.reset(unlocked=False)
    page = ext.full(ext.finger)
    unlocked(page, 10000)
    for wait in (0, 60, 150, 300, 500):
        lock(page)
        locked(page)
        page.evaluate('() => { window.hold = true; window.accept = undefined; }')
        page.locator('#passkey-unlock').click()
        page.wait_for_function('() => window.accept')
        page.locator('#master').fill(MASTER)
        page.evaluate('''wait => { window.hold = false; document.getElementById('unlock-submit').click();
            setTimeout(window.accept, wait); }''', wait)
        unlocked(page, 20000)
        page.wait_for_timeout(1500)
        unlocked(page)


def windows_hello(ext):
    """The same two pages when the fingerprint was set up through the HirzPass Windows app."""
    ext.reset(unlocked=True)
    ext.worker.evaluate(WINDOWS_HELLO)
    popup = ext.popup()
    unlocked(popup)
    enroll_fingerprint(popup)
    popup.close()

    full = ext.full()
    unlocked(full)
    ext.worker.evaluate('hello.verified = false')
    ext.worker.evaluate(TIME_OUT)
    locked(full)
    full.locator('#passkey-unlock').click()
    full.wait_for_timeout(1000)
    assert ext.worker.evaluate('hello.prompts') == 1
    locked(full)
    ext.worker.evaluate('hello.verified = true')
    full.locator('#passkey-unlock').click()
    unlocked(full, 10000)
    assert ext.worker.evaluate('hello.prompts') == 2
    lock(full)
    locked(full)
    popup = ext.popup()
    unlocked(popup, 10000)  # The popup asks as soon as it opens.
    assert ext.worker.evaluate('hello.prompts') == 3

    # An answer after Cancel opens the vault on no page. The background worker would open it by itself.
    lock(full)
    locked(popup)
    popup.close()
    ext.worker.evaluate('hello.hold = true')
    full.locator('#passkey-unlock').click()
    full.wait_for_timeout(500)
    expect(full.locator('#passkey-unlock')).to_have_text('Cancel fingerprint')
    full.locator('#passkey-unlock').click()
    expect(full.locator('#passkey-unlock')).to_have_text('Use fingerprint')
    ext.worker.evaluate('hello.accept()')
    full.wait_for_timeout(1500)
    locked(full)
    # The same while a wrong password is being checked.
    full.locator('#passkey-unlock').click()
    full.wait_for_timeout(500)
    full.locator('#master').fill('Not the right passphrase')
    full.evaluate('''() => { document.getElementById('unlock-submit').click();
        setTimeout(() => document.getElementById('passkey-unlock').click(), 50); }''')
    full.wait_for_timeout(200)
    ext.worker.evaluate('hello.accept()')
    full.wait_for_timeout(2500)
    locked(full)
    ext.worker.evaluate('hello.hold = false')
    full.locator('#passkey-unlock').click()
    unlocked(full, 10000)


def update_keeps_setup(ext):
    """A new version starts locked, but signed in and with the fingerprint still set up."""
    ext.reset(unlocked=True)
    manifest = ext.browser.extension / 'manifest.json'
    text = manifest.read_text(encoding='utf-8')
    manifest.write_text(text.replace('"version": "0.1.0"', '"version": "0.1.1"'), encoding='utf-8')
    old = ext.worker
    old.evaluate('setTimeout(() => chrome.runtime.reload(), 100)')
    end = time.monotonic() + 20
    while old in ext.context.service_workers and time.monotonic() < end:
        ext.finger.wait_for_timeout(100)
    assert ext.worker.evaluate('chrome.runtime.getManifest().version') == '0.1.1'
    popup = ext.popup()
    locked(popup)
    expect(popup.locator('#lock-email')).to_have_text(ext.email)
    unlocked(ext.full(ext.finger), 10000)
    assert ext.finger.evaluate('prompts') == 1


def nothing_secret_is_stored(ext):
    ext.reset(unlocked=True)
    stored = ext.worker.evaluate('''async () => JSON.stringify({
      local: await chrome.storage.local.get(null), session: await chrome.storage.session.get(null) })''')
    assert MASTER not in stored and PASSWORD not in stored
    assert json.loads(stored)['session'] == {}, stored
    assert not re.search(r'"(prfSecret|masterPassword|secret|key)"', stored)
    assert not [line for line in ext.console if MASTER in line or PASSWORD in line or FIXTURE in line]


ITEMS = {
    'password': {'username': 'buyer', 'password': 'pw-1'}, 'note': {'notes': 'text'}, 'card': {'cardNumber': '4111 1111 1111 1111'},
    'contact': {'fullName': 'Test Person'}, 'document': {},
}


def new_item(page, kind):
    page.locator('#add').click()
    page.locator(f'#create-item [data-create-item={kind}]').click()
    if kind == 'document':
        page.locator('#choose-document [data-document-type=passport]').click()
    expect(page.locator('#editor')).to_be_visible()


def every_item_in_both_pages(ext):
    """Every kind of item is made inside the page that is open, and the lock leaves nothing of it."""
    ext.reset(unlocked=True)
    for open_page, name in (ext.popup, 'popup'), (ext.full, 'full'):
        page = open_page()
        unlocked(page)
        pages = len(ext.context.pages)
        for kind, fields in ITEMS.items():
            new_item(page, kind)
            for field, value in {'title': f'{name} {kind}', **fields}.items():
                page.locator(f'#editor [name={field}]:enabled').fill(value)
            page.locator('#editor-save').click()
            expect(page.locator('#editor')).to_be_hidden(timeout=20000)
            expect(page.locator('#records')).to_contain_text(f'{name} {kind}')
        assert len(ext.context.pages) == pages, 'Making an item opened another page'
    lock(page)
    locked(page)
    assert '4111' not in page.content()


def typing_waits_in_memory(ext):
    """The popup closes when the user clicks outside it. What was typed is back when it opens again."""
    ext.reset(unlocked=True)
    popup = ext.popup()
    unlocked(popup)
    new_item(popup, 'password')
    popup.locator('#editor [name=title]').fill('Half typed')
    popup.locator('#editor [name=password]').fill('half-secret')
    popup.close()
    popup = ext.popup()
    expect(popup.locator('#editor [name=title]')).to_have_value('Half typed')
    expect(popup.locator('#editor [name=password]')).to_have_value('half-secret')
    stored = ext.worker.evaluate("""async () => JSON.stringify([
      await chrome.storage.local.get(null), await chrome.storage.session.get(null)])""")
    assert 'Half typed' not in stored and 'half-secret' not in stored
    popup.locator('#editor [data-close]').first.click()
    popup.wait_for_timeout(300)
    popup.close()
    popup = ext.popup()
    unlocked(popup)
    popup.wait_for_timeout(500)
    expect(popup.locator('#editor')).to_be_hidden()  # Back forgets it.
    new_item(popup, 'note')
    popup.locator('#editor [name=title]').fill('Lost with the lock')
    popup.wait_for_timeout(300)
    popup.close()
    ext.worker.evaluate(TIME_OUT)
    popup = ext.popup()
    unlock(popup)
    unlocked(popup, 20000)
    popup.wait_for_timeout(500)
    expect(popup.locator('#editor')).to_be_hidden()


def sign_out_ends_both(ext):
    ext.reset(unlocked=True)
    full, popup = ext.full(), ext.popup()
    unlocked(full)
    unlocked(popup)
    full.locator('#laptop-account').click()
    full.locator('#profile-logout').click()
    expect(full.locator('#email-sign-in')).to_be_visible(timeout=10000)
    expect(popup.locator('#shell[data-view=unlocked]')).to_have_count(0)
    assert FIXTURE not in full.locator('body').text_content() + popup.locator('body').text_content()


def enroll_fingerprint(page):
    page.evaluate("document.querySelector('#profile-settings').click()")
    switch = page.locator('#biometric-switch')
    if switch.is_checked():
        switch.click()
        # The switch is off at once, but a click before the fingerprint is gone would only remove it again.
        expect(page.locator('#passkey-remove')).to_be_enabled(timeout=20000)
        expect(switch).not_to_be_checked()
    switch.click()
    page.locator('#master-prompt [name=password]').fill(MASTER)
    page.locator('#master-prompt button[type=submit]').click()
    expect(switch).to_be_checked(timeout=20000)


def prepare(browser, email):
    """Signs in and unlocks in the popup, which is then closed."""
    with browser.attach() as context:
        popup = context.new_page()
        popup.set_viewport_size({'width': 380, 'height': 600})
        popup.goto(browser.url('popup.html'))
        sign_in(popup, email)
        unlock(popup)
        unlocked(popup, 20000)
        popup.close()


def quiet_minute(browser):
    """Without a debugger attached the browser may stop the idle worker; the vault must not lock early."""
    with browser.attach() as context:
        popup = context.new_page()
        popup.set_viewport_size({'width': 380, 'height': 600})
        popup.goto(browser.url('popup.html'))
        unlocked(popup)
        popup.add_locator_handler(popup.locator('#recovery-reset-dialog'), lambda: popup.locator('#recovery-later').click())
        with context.expect_page() as opened:
            popup.locator('#full-screen').click()
        unlocked(opened.value)


CHECKS = [
    full_view_opens_unlocked, popup_opens_unlocked, unlocking_one_unlocks_the_other, lock_in_popup_locks_full_view,
    lock_in_full_view_locks_popup, timeout_locks_both, opening_does_not_extend_the_time, fingerprint_opens,
    cancel_then_retry, password_works_while_the_prompt_is_open, password_and_fingerprint_at_once, every_item_in_both_pages, typing_waits_in_memory, update_keeps_setup,
    nothing_secret_is_stored, windows_hello, sign_out_ends_both,
]
failed = []


def run(name, check, *args):
    try:
        check(*args)
        print(f'  passed: {name}', flush=True)
    except Exception as error:
        failed.append(name)
        lines = [step.lineno for step in traceback.extract_tb(error.__traceback__) if step.filename == __file__]
        reason = str(error).split('Aria snapshot')[0].strip()
        print(f'  FAILED: {name} (lines {lines[1:]})\n    ' + reason.replace('\n', '\n    ')[:600], flush=True)


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as one, \
        tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as two, sync_playwright() as runner:
    web = runner.chromium.launch()
    account = create_account(web, FIXTURE)
    web.close()
    quiet, busy = ExtensionBrowser(runner, one), ExtensionBrowser(runner, two)
    try:
        # The first browser is left alone while the second one runs every other check.
        quiet.start()
        prepare(quiet, account)
        since = time.monotonic()
        busy.start()
        with busy.attach() as shared:
            extension = Extension(busy, shared, account)
            sign_in(extension.popup(extension.finger), account)
            extension.reset(unlocked=True)
            page = extension.popup(extension.finger)
            unlocked(page)
            enroll_fingerprint(page)
            for check in CHECKS:
                run(check.__name__.replace('_', ' '), check, extension)
        time.sleep(max(0, IDLE_SECONDS - (time.monotonic() - since)))
        run('full view opens unlocked after a quiet minute', quiet_minute, quiet)
    finally:
        quiet.stop()
        busy.stop()
assert not failed, f'{len(failed)} extension checks failed: {", ".join(failed)}'
print('Extension: shared vault, fingerprint unlock, every kind of item and unfinished typing passed')
