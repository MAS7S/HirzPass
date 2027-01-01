"""Runs the built browser extension in a real Chromium against the Firebase emulators."""
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.request import Request, urlopen

from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'
PASSWORD = 'Account fixture password for Hirz'
PROJECT = 'demo-password-vault'


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


@contextmanager
def serve(folder):
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=ROOT / folder)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/'
        finally:
            server.shutdown()


def sign_in(page, url, email):
    form = page.locator('#email-sign-in')
    form.locator('[name=email]').fill(email)
    form.locator('[name=password]').fill(PASSWORD)
    form.get_by_role('button', name='Sign in', exact=True).click()
    expect(page).to_have_url(url, timeout=20000)


def register(page, url, email):
    """Creates a verified, invited account and signs in with it."""
    page.goto(url + 'auth.html')
    form = page.locator('#email-sign-in')
    form.locator('[name=email]').fill(email)
    form.locator('[name=password]').fill(PASSWORD)
    form.get_by_role('button', name='Create sync account').click()
    expect(page.locator('#auth-error')).to_contain_text('verification link', timeout=20000)
    with urlopen(f'http://127.0.0.1:9099/emulator/v1/projects/{PROJECT}/oobCodes', timeout=10) as response:
        codes = json.load(response)['oobCodes']
    with urlopen(next(code['oobLink'] for code in codes if code['email'] == email), timeout=10) as response:
        assert response.status == 200
    request = Request(
        f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/{email}',
        json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
        headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'}, method='PATCH')
    with urlopen(request, timeout=10) as response:
        assert response.status == 200
    sign_in(page, url, email)


def no_vault_here(page):
    """After a sign-in without a vault of that account on this device, the page for choosing a vault shows none."""
    expect(page.locator('#vault-choice')).to_be_visible(timeout=20000)
    expect(page.locator('#vault-choice-here')).to_be_hidden()


def open_google(page):
    """Presses Continue with Google and returns the window of the emulator.

    The emulator answers through a hidden frame. When that frame loads just after the window opens, Playwright can leave
    it waiting forever; a browser without Playwright does not. Only then, when the frame itself never loaded, this starts again."""
    for _ in range(5):
        loaded = []
        page.on('requestfinished', lambda request, loaded=loaded: '/emulator/auth/iframe' in request.url and loaded.append(request))
        with page.expect_popup() as result:
            page.locator('#google-sign-in').click()
        result.value.wait_for_load_state()
        for _ in range(100):
            if loaded:
                return result.value
            page.wait_for_timeout(50)
        print('The frame of the Google window did not load, so the window opens again', flush=True)
        result.value.close()
        page.reload()
    raise AssertionError('The frame of the Google window never loaded')


def cancel_google(page):
    """Presses Continue with Google and closes the window, like a person who changes their mind.

    The window loads first: closing it while it still loads can freeze the whole test browser."""
    with page.expect_popup() as popup:
        page.locator('#google-sign-in').click()
    popup.value.wait_for_load_state()
    popup.value.close()


def choose_new(page):
    """Leads to the page that creates a vault, also from the page for choosing one."""
    choice, create = page.locator('#choose-new'), page.locator('#master-confirm')
    expect(choice.or_(create).filter(visible=True).first).to_be_visible(timeout=20000)
    if choice.is_visible():
        choice.click()
    expect(create).to_be_visible()


def confirm_master(page, password=MASTER, vault=None):
    """Answers the box that asks for the master password, and for the name of a `vault` that is deleted."""
    if vault:
        page.locator('#master-prompt [name=vault]').fill(vault)
    page.locator('#master-prompt [name=password]').fill(password)
    page.locator('#master-prompt button[type=submit]').click()
    expect(page.locator('#master-prompt')).to_be_hidden(timeout=20000)


def vault_to_delete(page):
    """The name that the box shows when a vault is deleted, if it has one."""
    shown = page.locator('#master-prompt-help').text_content()
    return shown.split('\u2068')[1].split('\u2069')[0] if '\u2068' in shown else None


def call(url, data=None, method='POST', owner=False):
    headers = {'Content-Type': 'application/json', **({'Authorization': 'Bearer owner'} if owner else {})}
    body = None if data is None else json.dumps(data).encode()
    with urlopen(Request(url, body, headers=headers, method=method), timeout=10) as response:
        return json.load(response)


def create_user(email, invited=True):
    """A verified account made without the page. Returns its id."""
    auth = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:{}?key=demo-api-key'
    user = call(auth.format('signUp'), {'email': email, 'password': PASSWORD, 'returnSecureToken': True})
    call(auth.format('sendOobCode'), {'requestType': 'VERIFY_EMAIL', 'idToken': user['idToken']})
    codes = call(f'http://127.0.0.1:9099/emulator/v1/projects/{PROJECT}/oobCodes', method='GET')['oobCodes']
    with urlopen(next(code['oobLink'] for code in codes if code['email'] == email), timeout=10) as response:
        assert response.status == 200
    if invited:
        invite(email)
    return user['localId']


def invite(email):
    call(f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/{email}',
         {'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}},
         'PATCH', owner=True)


def create_account(browser, title):
    """An account whose synced vault holds one login."""
    email = f'extension-{uuid.uuid4().hex[:8]}@example.test'
    with serve('dist-emulator') as url, browser.new_context(viewport={'width': 390, 'height': 844}) as context:
        page = context.new_page()
        register(page, url, email)
        choose_new(page)
        page.locator('#master').fill(MASTER)
        page.locator('#master-confirm').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        if page.locator('#recovery-later').is_visible():
            page.locator('#recovery-later').click()
        page.locator('#vault-empty:visible, #records .record').first.wait_for()  # Until then nobody knows whether it is empty.
        page.locator('#add:visible, #empty-add:visible').click()
        page.locator('.sheet-action[data-create-item=password]').click()
        page.locator('#editor [name=title]').fill(title)
        page.locator('#editor [name=username]').fill('person@example.test')
        page.get_by_role('button', name='Save account').click()
        expect(page.locator('#records')).to_contain_text(title)
        page.locator('#cloud').click()
        page.get_by_role('button', name='Link current vault').click()
        expect(page.locator('#sync')).to_be_hidden(timeout=25000)
    return email


class ExtensionBrowser:
    """Chromium with the extension, in its own profile. Nothing is attached to it between two `attach` blocks,
    because the browser never stops an idle extension worker while a debugger watches it."""

    def __init__(self, runner, folder):
        self.runner = runner
        self.folder = Path(folder)
        self.extension = self.folder / 'extension'
        source = Path(os.getenv('HIRZ_EXTENSION', ROOT / 'dist-extension-emulator'))
        shutil.copytree(source, self.extension)
        self.id = None
        self.process = None

    def start(self):
        profile = self.folder / 'profile'
        port = profile / 'DevToolsActivePort'
        port.unlink(missing_ok=True)
        self.process = subprocess.Popen([
            os.getenv('HIRZ_CHROMIUM') or self.runner.chromium.executable_path, '--headless=new',
            *(['--no-sandbox'] if sys.platform == 'linux' else []), '--remote-debugging-port=0',
            f'--user-data-dir={profile}', '--no-first-run', '--no-default-browser-check',
            f'--disable-extensions-except={self.extension}', f'--load-extension={self.extension}', 'about:blank',
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        end = time.monotonic() + 20
        while not (port.exists() and port.read_text().strip()):
            assert self.process.poll() is None and time.monotonic() < end, 'Chromium did not start'
            time.sleep(0.1)
        self.address = f'http://127.0.0.1:{port.read_text().split()[0]}'

    def stop(self):
        if self.process:
            self.process.terminate()
            self.process.wait(20)
            self.process = None

    @contextmanager
    def attach(self):
        browser = self.runner.chromium.connect_over_cdp(self.address)
        try:
            context = browser.contexts[0]
            if not self.id:
                self.id = self.find_worker(context).url.split('/')[2]
                # Without developer mode Chromium turns an unpacked extension off when it reloads.
                page = context.new_page()
                page.goto('chrome://extensions/')
                page.evaluate('chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })')
                page.close()
            yield context
        finally:
            browser.close()

    def find_worker(self, context):
        """The background worker of this extension; Chromium has built-in extensions of its own."""
        end = time.monotonic() + 20
        while time.monotonic() < end:
            for worker in context.service_workers:
                if self.id is None and worker.evaluate('chrome.runtime.getManifest().name') == 'HirzPass':
                    return worker
                if self.id and worker.url.startswith(self.url('')):
                    return worker
            # A worker that starts now shows up only while Playwright handles events, which a plain sleep never lets it do.
            if context.pages:
                context.pages[0].wait_for_timeout(100)
            else:
                time.sleep(0.1)
        raise AssertionError('The extension worker did not start')

    def url(self, page):
        return f'chrome-extension://{self.id}/{page}'
