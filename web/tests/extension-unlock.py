"""The popup and the full view of the browser extension share one lock state and one fingerprint unlock.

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
      postMessage: message => setTimeout(() => listener(answer(message)), 50),
    };
  };
  chrome.runtime.sendNativeMessage = async (_host, message) => answer(message);
}'''


def sign_in(page, email):
    page.locator('#signin-email').fill(email)
    page.locator('#signin-password').fill(PASSWORD)
    page.locator('#btn-signin-submit').click()
    expect(page.locator('#view-unlock')).to_be_visible(timeout=20000)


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

    def popup(self, page=None):
        page = page or self.context.new_page()
        page.goto(self.browser.url('popup.html'))
        return page

    def full(self, page=None):
        page = page or self.context.new_page()
        page.goto(self.browser.url('vault.html'))
        expect(page.locator('#state-loading')).to_be_hidden()
        return page

    def reset(self, *, unlocked):
        for page in self.context.pages:
            if page != self.finger:
                page.close()
        self.verify(True)
        page = self.popup(self.finger)
        expect(page.locator('#view-vault, #view-unlock').filter(visible=True)).to_have_count(1)
        if page.locator('#view-vault').is_visible():
            page.locator('#btn-header-lock').click()
        expect(page.locator('#view-unlock')).to_be_visible()
        if unlocked:
            page.locator('#unlock-master').fill(MASTER)
            page.locator('#unlock-master').press('Enter')
            expect(page.locator('#view-vault')).to_be_visible(timeout=20000)
        page.goto('about:blank')


def locked(page):
    """The page asks to unlock and nothing of the vault is left in it."""
    screen = '#state-locked' if 'vault.html' in page.url else '#view-unlock'
    expect(page.locator(screen)).to_be_visible()
    assert FIXTURE not in page.locator('body').text_content(), 'The locked page still holds vault content'


def unlocked(page, timeout=5000):
    expect(page.locator('#state-unlocked' if 'vault.html' in page.url else '#view-vault')).to_be_visible(timeout=timeout)
    expect(page.locator('body')).to_contain_text(FIXTURE)


def full_view_opens_unlocked(ext):
    ext.reset(unlocked=True)
    popup = ext.popup()
    unlocked(popup)
    with ext.context.expect_page() as opened:
        popup.locator('#btn-fullscreen').click()
    unlocked(opened.value)


def popup_opens_unlocked(ext):
    ext.reset(unlocked=False)
    full = ext.full()
    full.locator('#unlock-password').fill(MASTER)
    full.locator('#btn-unlock-submit').click()
    unlocked(full, 20000)
    unlocked(ext.popup())


def unlocking_one_unlocks_the_other(ext):
    ext.reset(unlocked=False)
    full, popup = ext.full(), ext.popup()
    locked(full)
    popup.locator('#unlock-master').fill(MASTER)
    popup.locator('#unlock-master').press('Enter')
    unlocked(popup, 20000)
    unlocked(full)


def lock_in_popup_locks_full_view(ext):
    ext.reset(unlocked=True)
    full, popup = ext.full(), ext.popup()
    unlocked(full)
    popup.locator('#btn-header-lock').click()
    locked(popup)
    locked(full)


def lock_in_full_view_locks_popup(ext):
    ext.reset(unlocked=True)
    popup, full = ext.popup(), ext.full()
    unlocked(popup)
    unlocked(full)
    full.locator('#btn-top-profile').click()
    full.locator('#btn-top-lock').click()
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
    full.locator('#nav-settings').evaluate('() => {}')
    full.wait_for_timeout(500)
    assert ext.worker.evaluate(AUTO_LOCK) == before, 'Opening the full view moved the auto-lock time'
    # Using it does count, exactly as in the popup.
    full.locator('#nav-generator').click()
    full.wait_for_timeout(500)
    assert ext.worker.evaluate(AUTO_LOCK) > before, 'Using the full view did not count as activity'


def fingerprint_popup(ext):
    ext.reset(unlocked=False)
    popup = ext.popup(ext.finger)
    expect(popup.locator('#btn-biometric-unlock')).to_be_visible()
    popup.locator('#btn-biometric-unlock').click()
    unlocked(popup)
    assert popup.evaluate('prompts') == 1


def fingerprint_full_view(ext):
    ext.reset(unlocked=False)
    # Opened while locked: it asks by itself, once.
    full = ext.full(ext.finger)
    unlocked(full)
    assert full.evaluate('prompts') == 1
    # After "Lock" it waits for the button.
    full.locator('#btn-top-profile').click()
    full.locator('#btn-top-lock').click()
    locked(full)
    full.mouse.move(20, 20)
    full.mouse.move(60, 60)
    full.wait_for_timeout(500)
    assert full.evaluate('prompts') == 1, 'It asked for the fingerprint right after Lock'
    full.locator('#btn-biometric-unlock').click()
    unlocked(full)
    assert full.evaluate('prompts') == 2


def cancel_then_retry(ext):
    for open_page, button, error in (
        (ext.popup, '#btn-biometric-unlock', '#unlock-error'),
        (ext.full, '#btn-biometric-unlock', '#unlock-error'),
    ):
        ext.reset(unlocked=True)
        page = open_page(ext.finger)
        unlocked(page)
        ext.log.clear()
        ext.worker.evaluate(TIME_OUT)
        locked(page)
        expect(page.locator(button)).to_be_visible()
        page.evaluate('cancel = true')
        if open_page == ext.full:
            # The person is back: the prompt appears by itself.
            page.mouse.move(20, 20)
            page.mouse.move(40, 40)
        else:
            page.locator(button).click()
        expect(page.locator(error)).to_be_visible(timeout=10000)
        assert page.evaluate('prompts') == 1
        # Cancelled: nothing asks again, and both ways to unlock are still there.
        for step in range(3):
            page.mouse.move(60 + step, 60)
            page.evaluate("window.dispatchEvent(new Event('focus'))")
        page.wait_for_timeout(500)
        locked(page)
        assert page.evaluate('prompts') == 1, 'The cancelled prompt came back by itself'
        expect(page.locator(button)).to_be_enabled()
        expect(page.locator('#unlock-password, #unlock-master')).to_be_enabled()
        assert [line for line in ext.log if 'NotAllowedError' in line], ext.log
        page.evaluate('cancel = false')
        ext.verify(False)
        page.locator(button).click()
        expect(page.locator(error)).to_have_text(re.compile('failed'))
        locked(page)
        ext.verify(True)
        page.locator(button).click()
        unlocked(page)
        assert page.evaluate('prompts') == 3


def password_works_while_the_prompt_is_open(ext):
    ext.reset(unlocked=True)
    full = ext.full()
    unlocked(full)
    full.evaluate('leaveOpen = true')
    ext.worker.evaluate(TIME_OUT)
    locked(full)
    full.locator('#btn-biometric-unlock').click()
    expect(full.locator('#btn-biometric-unlock')).to_be_disabled()
    full.locator('#unlock-password').fill(MASTER)
    full.locator('#unlock-password').press('Enter')
    unlocked(full, 20000)


def windows_hello(ext):
    """The same two pages when the fingerprint was set up through the HirzPass Windows app."""
    ext.reset(unlocked=True)
    ext.worker.evaluate(WINDOWS_HELLO)
    popup = ext.popup()
    popup.locator('#btn-account').click()
    popup.locator('#btn-settings').click()
    if popup.locator('#btn-biometric-disable').is_visible():
        popup.locator('#btn-biometric-disable').click()
    popup.locator('#btn-biometric-enable').click()
    popup.locator('#biometric-enroll-master').fill(MASTER)
    popup.locator('#btn-biometric-confirm').click()
    expect(popup.locator('#biometric-active-row')).to_be_visible(timeout=20000)
    popup.close()

    full = ext.full()
    unlocked(full)
    ext.worker.evaluate('hello.verified = false')
    ext.worker.evaluate(TIME_OUT)
    locked(full)
    full.mouse.move(20, 20)
    full.mouse.move(40, 40)
    expect(full.locator('#unlock-error')).to_be_visible()
    full.mouse.move(60, 60)
    full.wait_for_timeout(500)
    assert ext.worker.evaluate('hello.prompts') == 1
    locked(full)
    ext.worker.evaluate('hello.verified = true')
    full.locator('#btn-biometric-unlock').click()
    unlocked(full)
    assert ext.worker.evaluate('hello.prompts') == 2
    full.locator('#btn-top-profile').click()
    full.locator('#btn-top-lock').click()
    locked(full)
    unlocked(ext.popup())  # The popup asks as soon as it opens.
    assert ext.worker.evaluate('hello.prompts') == 3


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
    expect(popup.locator('#unlock-email')).to_have_text(ext.email)
    unlocked(ext.full(ext.finger))
    assert ext.finger.evaluate('prompts') == 1


def nothing_secret_is_stored(ext):
    ext.reset(unlocked=True)
    stored = ext.worker.evaluate('''async () => JSON.stringify({
      local: await chrome.storage.local.get(null), session: await chrome.storage.session.get(null) })''')
    assert MASTER not in stored and PASSWORD not in stored
    assert json.loads(stored)['session'] == {}, stored
    assert not re.search(r'"(prfSecret|masterPassword|secret|key)"', stored)
    assert not [line for line in ext.console if MASTER in line or PASSWORD in line or FIXTURE in line]
    # Everything the extension logs is one short line that names the error and nothing else.
    assert ext.log, 'The failed fingerprint unlocks were not logged'
    for line in ext.log:
        assert re.fullmatch(r'HirzPass fingerprint unlock: [A-Za-z.]{1,60}', line), line


def other_items_in_the_full_view(ext):
    """A card is made, read and changed in the full page. The popup leads there, and the lock leaves nothing of it."""
    ext.reset(unlocked=True)
    full = ext.full()
    unlocked(full)
    full.locator('#btn-create-item').click()
    full.locator('#create-menu [data-create=card]').click()
    full.locator('#other-title').fill('Card fixture')
    full.locator('#btn-other-save').click()
    expect(full.locator('#other-error')).not_to_be_empty()
    full.locator('#other-cardNumber').fill('4111 1111 1111 1111')
    full.locator('#btn-other-save').click()
    expect(full.locator('#other-drawer')).to_be_hidden(timeout=20000)
    full.locator('.item-title', has_text='Card fixture').click()
    expect(full.locator('#detail-other')).not_to_contain_text('4111')
    full.locator('#detail-other .reveal-btn').click()
    expect(full.locator('#detail-other')).to_contain_text('4111')
    full.keyboard.press('Control+Shift+L')
    expect(full.locator('#state-locked')).to_be_visible()
    assert '4111' not in full.content()


def sign_out_ends_both(ext):
    ext.reset(unlocked=True)
    full, popup = ext.full(), ext.popup()
    unlocked(full)
    unlocked(popup)
    full.locator('#nav-settings').click()
    full.locator('#btn-sign-out').click()
    expect(full.locator('#state-signed-out')).to_be_visible()
    expect(popup.locator('#view-signin')).to_be_visible()
    assert FIXTURE not in full.locator('body').text_content() + popup.locator('body').text_content()


def enroll_fingerprint(ext):
    page = ext.popup(ext.finger)
    page.locator('#btn-account').click()
    page.locator('#btn-settings').click()
    page.locator('#btn-biometric-enable').click()
    page.locator('#biometric-enroll-master').fill(MASTER)
    page.locator('#btn-biometric-confirm').click()
    expect(page.locator('#biometric-active-row')).to_be_visible(timeout=20000)


def prepare(browser, email):
    """Signs in and unlocks in the popup, which is then closed."""
    with browser.attach() as context:
        popup = context.new_page()
        popup.goto(browser.url('popup.html'))
        sign_in(popup, email)
        popup.locator('#unlock-master').fill(MASTER)
        popup.locator('#unlock-master').press('Enter')
        unlocked(popup, 20000)
        popup.close()


def quiet_minute(browser):
    """Without a debugger attached the browser may stop the idle worker; the vault must not lock early."""
    with browser.attach() as context:
        popup = context.new_page()
        popup.goto(browser.url('popup.html'))
        unlocked(popup)
        with context.expect_page() as opened:
            popup.locator('#btn-fullscreen').click()
        unlocked(opened.value)


CHECKS = [
    full_view_opens_unlocked, popup_opens_unlocked, unlocking_one_unlocks_the_other, lock_in_popup_locks_full_view,
    lock_in_full_view_locks_popup, timeout_locks_both, opening_does_not_extend_the_time, fingerprint_popup,
    fingerprint_full_view, cancel_then_retry, password_works_while_the_prompt_is_open, update_keeps_setup,
    nothing_secret_is_stored, other_items_in_the_full_view, windows_hello, sign_out_ends_both,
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
            enroll_fingerprint(extension)
            for check in CHECKS:
                run(check.__name__.replace('_', ' '), check, extension)
        time.sleep(max(0, IDLE_SECONDS - (time.monotonic() - since)))
        run('full view opens unlocked after a quiet minute', quiet_minute, quiet)
    finally:
        quiet.stop()
        busy.stop()
assert not failed, f'{len(failed)} extension checks failed: {", ".join(failed)}'
print('Extension: shared lock state and fingerprint unlock in the popup and the full view passed')
