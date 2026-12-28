"""Second sign-in step, against the Auth and Firestore emulators: python3 web/tests/two-step.py

The Auth emulator does not know authenticator apps. AuthenticatorServer adds that part in front of it
with the request and response shapes of the real service, and checks real time-based codes.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import struct
import time
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

from extension_browser import choose_new

ROOT = Path(__file__).resolve().parents[2]
EN = json.loads((ROOT / 'web/src/locales/en.json').read_text('utf-8'))
MASTER = 'This is the local vault passphrase'
PASSWORD = 'Account fixture password for Hirz'
AUTH = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/'
PROJECT = 'demo-password-vault'
SHOTS = os.getenv('HIRZ_UI_SCREENSHOTS')


def send(url, body, method='POST'):
    request = Request(url, json.dumps(body).encode(), method=method,
                      headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'})
    with urlopen(request, timeout=10) as response:
        return json.load(response)


def code_at(key, step=0):
    counter = struct.pack('>Q', int(time.time()) // 30 + step)
    digest = hmac.new(base64.b32decode(key), counter, hashlib.sha1).digest()
    start = digest[-1] & 15
    return f'{(struct.unpack(">I", digest[start:start + 4])[0] & 0x7fffffff) % 1000000:06d}'


def wrong_code(key):
    return next(code for code in ('000000', '111111', '222222', '333333')
                if code not in [code_at(key, step) for step in (-1, 0, 1, 2)])


class AuthenticatorServer:
    """One account's authenticator app factor, as Firebase Authentication with Identity Platform keeps it."""

    def __init__(self, page):
        self.enabled = True
        self.answer = None  # What the service says instead of finishing the setup.
        self.lost = False  # The setup is saved, but the answer about it fails.
        self.key = self.factor = None
        self.held = {}
        self.calls = []
        self.serve(page.context)

    def serve(self, context):
        context.route(re.compile(r'^http://127\.0\.0\.1:9099/.*(accounts[:/]|mfa)'), self.handle)

    def close(self, context):
        """The app asks for the account in the background. A context that closes during an answer fails the next step."""
        context.unroute_all(behavior='wait')
        context.close()

    def info(self):
        return [{'mfaEnrollmentId': self.factor, 'enrolledAt': '2026-12-24T00:00:00Z', 'totpInfo': {}}]

    def accepts(self, code):
        return code in [code_at(self.key, step) for step in (-1, 0, 1)]

    def handle(self, route):
        name = route.request.url.split('?')[0].split('/accounts')[-1].strip(':/')
        if route.request.method != 'POST':
            return route.fallback()
        body = route.request.post_data_json if 'json' in route.request.headers.get('content-type', '') else {}
        self.calls.append(name)

        def fail(message):
            route.fulfill(status=400, json={'error': {'code': 400, 'message': message}})

        if name == 'mfaEnrollment:start':
            if not self.enabled:
                return fail('OPERATION_NOT_ALLOWED : TOTP based MFA not enabled.')
            self.key = base64.b32encode(os.urandom(20)).decode()
            return route.fulfill(json={'totpSessionInfo': {
                'sharedSecretKey': self.key, 'verificationCodeLength': 6, 'hashingAlgorithm': 'SHA1', 'periodSec': 30,
                'sessionInfo': 'enrolment', 'finalizeEnrollmentTime': '2099-01-01T00:00:00Z'}})
        if name == 'mfaEnrollment:finalize':
            assert body['totpVerificationInfo']['sessionInfo'] == 'enrolment'
            if not body.get('displayName'):
                return fail('MISSING_DISPLAY_NAME : display name cannot be empty')
            if self.answer:
                return fail(self.answer)
            if not self.accepts(body['totpVerificationInfo']['verificationCode']):
                return fail('INVALID_CODE')
            self.factor = uuid.uuid4().hex
            self.owner = self.signed_in
            if self.lost:
                return fail('INTERNAL_ERROR')
            return route.fulfill(json={'idToken': body['idToken'], 'refreshToken': self.refresh, 'totpAuthInfo': {}})
        if name == 'mfaEnrollment:withdraw':
            assert body['mfaEnrollmentId'] == self.factor
            self.factor = None
            return route.fulfill(json={'idToken': body['idToken'], 'refreshToken': self.refresh})
        if name == 'mfaSignIn:finalize':
            held = self.held.get(body['mfaPendingCredential'])
            if not held:
                return fail('INVALID_MFA_PENDING_CREDENTIAL')
            assert body['mfaEnrollmentId'] == self.factor
            if not self.accepts(body['totpVerificationInfo']['verificationCode']):
                return fail('INVALID_CODE')
            self.held.clear()
            return route.fulfill(json={'idToken': held['idToken'], 'refreshToken': held['refreshToken']})
        if name in ('signInWithPassword', 'signInWithIdp'):
            response = route.fetch()
            result = response.json()
            if not response.ok:
                return route.fulfill(response=response)
            self.refresh = result['refreshToken']
            self.signed_in = result['localId']
            if not self.factor or self.owner != self.signed_in:
                return route.fulfill(response=response, json=result)
            # The first step alone never hands out a session.
            pending = uuid.uuid4().hex
            self.held[pending] = {key: result.pop(key) for key in ('idToken', 'refreshToken')}
            result.pop('expiresIn', None)
            return route.fulfill(response=response, json={**result, 'mfaPendingCredential': pending, 'mfaInfo': self.info()})
        if name == 'lookup':
            response = route.fetch()
            result = response.json()
            if response.ok and self.factor and result['users'][0]['localId'] == self.owner:
                result['users'][0]['mfaInfo'] = self.info()
            return route.fulfill(response=response, json=result)
        return route.fallback()


def invite(email):
    send(f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/{email}',
         {'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}, 'PATCH')


def shot(page, name):
    if SHOTS:
        Path(SHOTS).mkdir(parents=True, exist_ok=True)
        page.wait_for_timeout(300)
        page.screenshot(path=str(Path(SHOTS) / f'{name}.png'))


def unlock(page, create=False):
    if create:
        choose_new(page)
    page.locator('#master').fill(MASTER)
    if create:
        page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)


def settings(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    expect(page.locator('#mfa-switch')).to_be_enabled(timeout=20000)


def close(page):
    page.locator('#security-settings [data-close]').first.click()


def set_up(page, server):
    """Complete the open setup form, first with a wrong code."""
    setup = page.locator('#mfa-setup')
    expect(setup).to_be_visible(timeout=20000)
    expect(page.locator('#mfa-key')).to_have_text(server.key)
    setup.locator('[name=code]').fill(code_at(server.key))
    setup.locator('[type=submit]').click()
    assert server.factor is None, 'The setup key must be saved first'
    setup.locator('[name=saved]').check()
    setup.locator('[name=code]').fill(wrong_code(server.key))
    setup.locator('[type=submit]').click()
    expect(setup.locator('.form-message')).to_have_text(EN['mfa.wrongCode'])
    assert server.factor is None
    setup.locator('[name=code]').fill(code_at(server.key))
    setup.locator('[type=submit]').click()
    expect(page.locator('#mfa-dialog')).to_be_hidden(timeout=20000)
    assert server.factor
    expect(page.locator('#mfa-key')).to_have_text('')
    expect(page.locator('#mfa-qr svg')).to_have_count(0)


def read_qr(page):
    """Read the shown code the way a phone camera does."""
    reader = (ROOT / 'node_modules/jsqr/dist/jsQR.js').read_text()
    page.evaluate('(() => { const module = { exports: {} }, exports = module.exports;' + reader + ';window.readQr = module.exports; })()')
    return page.locator('#mfa-qr').evaluate("""async box => {
        const image = new Image();
        const svg = box.querySelector('svg').cloneNode(true);
        svg.setAttribute('width', 600); svg.setAttribute('height', 600);
        image.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
        await image.decode();
        const context = new OffscreenCanvas(600, 600).getContext('2d');
        context.fillStyle = '#fff'; context.fillRect(0, 0, 600, 600);
        context.drawImage(image, 0, 0);
        const reader = window.readQr.default ?? window.readQr;
        return reader(context.getImageData(0, 0, 600, 600).data, 600, 600)?.data;
    }""")


def create_user(email):
    account = send(AUTH + 'v1/accounts:signUp?key=demo-api-key', {'email': email, 'password': PASSWORD})
    send(AUTH + f'v1/projects/{PROJECT}/accounts:update', {'localId': account['localId'], 'emailVerified': True})
    invite(email)


def add_protected_account(browser, url, server, email):
    """Add account asks for the code as well, also when the vault locks while the user reads the code elsewhere."""
    other = f'other-{email}'
    create_user(other)
    with browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block') as context:
        server.serve(context)
        page = context.new_page()
        page.set_default_timeout(10000)
        form, step = page.locator('#email-sign-in'), page.locator('#second-step')
        page.goto(url + 'auth.html')
        form.locator('[name=email]').fill(other)
        form.locator('[name=password]').fill(PASSWORD)
        form.locator('[value=login]').click()
        expect(page).to_have_url(url, timeout=20000)
        unlock(page, create=True)
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#switch-account').click()

        def first_step():
            page.locator('#accounts-add').click()
            page.locator('#account-email [name=email]').fill(email)
            page.locator('#account-email button').click()
            form.locator('[name=password]').fill(PASSWORD)
            form.locator('[value=login]').click()
            expect(step).to_be_visible(timeout=20000)
            expect(form).to_be_hidden()

        first_step()
        page.locator('#accounts-back').click()  # Back gives up the code.
        expect(form).to_be_visible()
        page.locator('#accounts-back').click()
        page.locator('#accounts-back').click()
        expect(page.locator('#accounts-list li')).to_have_count(1)
        first_step()
        page.evaluate("() => { const c = document.querySelector('#lock-on-hide'); if (!c.checked) c.click(); }")  # Off in a new vault.
        page.evaluate("""() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: true });
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
        page.evaluate("""() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: false });
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        expect(step).to_be_visible()
        step.locator('[name=code]').fill(wrong_code(server.key))
        step.locator('[type=submit]').click()
        expect(page.locator('#auth-error')).to_have_text(EN['mfa.wrongCode'])
        step.locator('[name=code]').fill(code_at(server.key))
        step.locator('[type=submit]').click()
        expect(page.locator('#accounts-open')).to_be_visible(timeout=20000)
        unlock(page, create=True)  # The account is saved with its first vault.
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#switch-account').click()
        rows = page.locator('#accounts-list li')
        expect(rows).to_have_count(2)
        expect(rows.nth(0)).to_contain_text(other)
        expect(rows.nth(1).locator('[aria-current=true]')).to_contain_text(email)
        server.close(context)


def password_account(browser, url):
    email = f'two-step-{uuid.uuid4().hex[:8]}@example.test'
    create_user(email)
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block',
                                  device_scale_factor=2 if SHOTS else 1)
    page = context.new_page()
    page.set_default_timeout(10000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    server = AuthenticatorServer(page)
    form = page.locator('#email-sign-in')
    step = page.locator('#second-step')

    def first_step():
        page.goto(url + 'auth.html')
        form.locator('[name=email]').fill(email)
        form.locator('[name=password]').fill(PASSWORD)
        form.locator('[value=login]').click()

    first_step()
    expect(page).to_have_url(url, timeout=20000)
    unlock(page, create=True)

    # Until the project accepts authenticator apps, the switch explains that and stays off.
    server.enabled = False
    settings(page)
    switch = page.locator('#mfa-switch')
    expect(switch).not_to_be_checked()
    shot(page, 'settings-off')
    switch.click()
    expect(page.locator('#notice')).to_have_text(EN['mfa.unavailable'], timeout=20000)
    expect(switch).not_to_be_checked()
    server.enabled = True

    # Closing the setup changes nothing. Reading the code in another app locks the vault, then setup continues.
    switch.click()
    expect(page.locator('#mfa-setup')).to_be_visible(timeout=20000)
    expect(switch).not_to_be_checked()
    page.locator('#mfa-dialog [data-close]').click()
    expect(switch).not_to_be_checked()
    expect(page.locator('#mfa-key')).to_have_text('')
    switch.click()
    expect(page.locator('#mfa-setup')).to_be_visible(timeout=20000)
    key = server.key
    link = urlsplit(read_qr(page))
    assert (link.scheme, link.netloc, unquote(link.path)) == ('otpauth', 'totp', f'/HirzPass:{email}'), link
    assert parse_qs(link.query)['secret'] == [key] and parse_qs(link.query)['issuer'] == ['HirzPass']
    shot(page, 'setup')
    page.evaluate("() => { const c = document.querySelector('#lock-on-hide'); if (!c.checked) c.click(); }")  # Off in a new vault.
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    expect(page.locator('#unlocked')).to_be_hidden()
    assert key not in page.content(), 'The setup key stays on the locked screen'
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    unlock(page)

    # A setup that ran out of time says so and starts again with a new key. An unknown answer shows its code.
    setup, confirm = page.locator('#mfa-setup'), page.locator('#mfa-confirm')
    for answer in ('TOTP_CHALLENGE_TIMEOUT : TOTP challenge timeout.', 'SESSION_EXPIRED', 'CREDENTIAL_TOO_OLD_LOGIN_AGAIN'):
        old, server.answer = server.key, answer
        setup.locator('[name=saved]').check()
        setup.locator('[name=code]').fill(code_at(server.key))
        setup.locator('[type=submit]').click()
        expect(confirm.locator('.form-message')).to_have_text(EN['mfa.expired'], timeout=20000)
        assert old not in page.content()
        confirm.locator('[name=password]').fill(PASSWORD)
        confirm.locator('[type=submit]').click()
        expect(setup).to_be_visible(timeout=20000)
        assert server.key != old
    server.answer = 'SOMETHING_NEW'
    setup.locator('[name=saved]').check()
    setup.locator('[name=code]').fill(code_at(server.key))
    setup.locator('[type=submit]').click()
    expect(setup.locator('.form-message')).to_contain_text('(auth/something-new)', timeout=20000)
    server.answer, key = None, server.key
    setup.locator('[name=saved]').uncheck()
    set_up(page, server)
    assert server.key == key
    settings(page)
    expect(switch).to_be_checked()
    shot(page, 'settings-on')
    close(page)

    # The password alone no longer opens the account.
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-logout').click()
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    first_step()
    expect(step).to_be_visible(timeout=20000)
    expect(form).to_be_hidden()
    expect(page.locator('#google-sign-in')).to_be_hidden()
    shot(page, 'sign-in-code')
    page.goto(url)
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    expect(form).to_be_visible()
    first_step()
    step.locator('[name=code]').fill(wrong_code(key))
    step.locator('[type=submit]').click()
    expect(page.locator('#auth-error')).to_have_text(EN['mfa.wrongCode'])
    page.locator('#sign-in-back').click()  # Back gives up the code.
    expect(form).to_be_visible()
    expect(page.locator('#auth-error')).to_have_text('')
    first_step()
    expect(step).to_be_visible(timeout=20000)
    server.held.clear()
    step.locator('[name=code]').fill(code_at(key))
    step.locator('[type=submit]').click()
    expect(page.locator('#auth-error')).to_have_text(EN['mfa.expired'])
    expect(form).to_be_visible()
    first_step()
    # The page for the code stays until the app opens. The sign-in form never shows in between.
    page.evaluate("""() => {
        sessionStorage.removeItem('fixture.flash');
        const watch = () => { if (document.querySelector('#second-step').hidden || !document.querySelector('#email-sign-in').hidden)
            sessionStorage.setItem('fixture.flash', '1'); };
        new MutationObserver(watch).observe(document.body, { attributes: true, subtree: true });
    }""")
    step.locator('[name=code]').fill(code_at(key))
    step.locator('[type=submit]').click()
    expect(page).to_have_url(url, timeout=20000)
    assert page.evaluate("sessionStorage.getItem('fixture.flash')") is None
    unlock(page)

    add_protected_account(browser, url, server, email)

    # Turning it off needs the password and a code, even right after a sign-in.
    settings(page)
    expect(switch).to_be_checked()
    switch.click()
    confirm = page.locator('#mfa-confirm')
    expect(confirm).to_be_visible(timeout=20000)
    expect(switch).to_be_checked()
    confirm.locator('[name=password]').fill('not the password')
    confirm.locator('[type=submit]').click()
    expect(confirm.locator('.form-message')).to_have_text(EN['error.syncCredentials'], timeout=20000)
    confirm.locator('[name=password]').fill(PASSWORD)
    shot(page, 'turn-off')
    confirm.locator('[type=submit]').click()
    code = page.locator('#mfa-code')
    expect(code).to_be_visible(timeout=20000)
    code.locator('[name=code]').fill(wrong_code(key))
    code.locator('[type=submit]').click()
    expect(code.locator('.form-message')).to_have_text(EN['mfa.wrongCode'])
    assert server.factor and 'mfaEnrollment:withdraw' not in server.calls
    code.locator('[name=code]').fill(code_at(key))
    code.locator('[type=submit]').click()
    expect(page.locator('#mfa-dialog')).to_be_hidden(timeout=20000)
    expect(switch).not_to_be_checked()
    assert server.factor is None

    # An older session has to confirm the password before turning it on. Offline, the switch cannot be used.
    context.add_init_script('const now = Date.now; Date.now = () => now() + 6 * 60000;')
    page.goto(url)
    unlock(page)
    settings(page)
    switch.click()
    expect(confirm).to_be_visible(timeout=20000)
    confirm.locator('[name=password]').fill(PASSWORD)
    confirm.locator('[type=submit]').click()
    # The switch follows the account even when the last answer is lost.
    server.lost = True
    expect(setup).to_be_visible(timeout=20000)
    setup.locator('[name=saved]').check()
    setup.locator('[name=code]').fill(code_at(server.key))
    setup.locator('[type=submit]').click()
    expect(page.locator('#mfa-dialog')).to_be_hidden(timeout=20000)
    expect(switch).to_be_checked()
    close(page)
    context.set_offline(True)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    expect(switch).to_be_disabled()
    expect(switch).to_be_checked()
    assert not errors, errors
    server.close(context)
    print('Two-step sign-in: setup, lock during setup, sign-in, wrong and expired codes, turning off, old session and offline passed')


# The installed app gets the Google token from the system. On the web, only the sign-in page can ask Google.
SYSTEM_GOOGLE = """(() => {
  if (!%s) return;
  globalThis.isTauri = true;
  const empty = '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}';
  globalThis.__TAURI_INTERNALS__ = { transformCallback: () => 1, async invoke(command, args) {
    switch (command) {
    case 'sign_in_google': return localStorage.getItem('fixture.token');
    case 'plugin:event|listen': return 1;
    case 'legacy_available': return false;
    case 'read_store': return JSON.parse(localStorage.getItem('fixture.store') || empty);
    case 'write_store':
      localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
      return true;
    }
  } };
})()"""


def google_account(browser, url, installed):
    name = uuid.uuid4().hex[:8]
    email = f'two-step-{name}@example.test'
    invite(email)
    token = json.dumps({'sub': name, 'email': email, 'email_verified': True})
    other = json.dumps({'sub': name + '-other', 'email': 'other-' + email, 'email_verified': True})
    context = browser.new_context(viewport={'width': 980, 'height': 800}, service_workers='block')
    context.add_init_script(SYSTEM_GOOGLE % ('true' if installed else "location.pathname.endsWith('auth.html')"))
    page = context.new_page()
    page.set_default_timeout(10000)
    server = AuthenticatorServer(page)
    switch, confirm, code = (page.locator(f'#mfa-{part}') for part in ('switch', 'confirm', 'code'))

    def use(value):
        page.evaluate("value => localStorage.setItem('fixture.token', value)", value)

    def sign_in(with_code):
        page.locator('#google-sign-in').click()
        if with_code:
            page.locator('#second-step [name=code]').fill(code_at(server.key))
            page.locator('#second-step [type=submit]').click()
        expect(page).to_have_url(url, timeout=20000)

    page.goto(url + 'auth.html')
    use(token)
    sign_in(False)
    unlock(page, create=True)
    settings(page)
    switch.click()
    set_up(page, server)
    expect(switch).to_be_checked()

    # Later, the session is no longer new.
    context.add_init_script('window.realNow = Date.now; Date.now = () => realNow() + 6 * 60000;')
    page.goto(url)
    unlock(page)
    settings(page)
    switch.click()
    expect(confirm).to_be_visible(timeout=20000)
    expect(confirm.locator('[name=password]')).to_be_hidden()
    if installed:
        use(other)
        confirm.get_by_role('button', name=EN['access.google']).click()
        expect(confirm.locator('.form-message')).to_have_text(EN['mfa.wrongAccount'], timeout=20000)
        use(token)
        confirm.locator('[type=submit]').click()
        code.locator('[name=code]').fill(code_at(server.key))
        code.locator('[type=submit]').click()
    else:
        # The web app sends the user to the sign-in page and continues after the vault opens again.
        expect(page.locator('#mfa-confirm-help')).to_have_text(EN['mfa.signInAgain'])
        context.add_init_script('Date.now = realNow;')
        confirm.locator('[type=submit]').click()
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        sign_in(True)
        unlock(page)
        expect(confirm).to_be_visible(timeout=20000)
        assert server.factor
        confirm.get_by_role('button', name=EN['mfa.turnOff']).click()
    expect(page.locator('#mfa-dialog')).to_be_hidden(timeout=20000)
    expect(page.locator('#notice')).to_have_text(EN['mfa.turnedOff'])
    assert server.factor is None
    server.close(context)
    print(f'Two-step sign-in with Google ({"installed app" if installed else "web"}): setup, confirmation and turning off passed')


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


with ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=ROOT / 'dist-emulator')) as httpd:
    Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as runner:
            chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
            address = f'http://127.0.0.1:{httpd.server_port}/'
            password_account(chromium, address)
            google_account(chromium, address, installed=True)
            google_account(chromium, address, installed=False)
            chromium.close()
    finally:
        httpd.shutdown()
