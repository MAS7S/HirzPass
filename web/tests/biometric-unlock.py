"""Fingerprint, Windows Hello and passkey unlock. Run after npm run build: python3 web/tests/biometric-unlock.py
The Windows part needs a signed-in account: npm run build:emulator, then --windows inside the emulators."""
import json
import os
import sys
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

from android_store import STORE
from extension_browser import choose_new, confirm_master, no_vault_here

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'
LOCKOUT = 'Too many tries. Use your master password or try again later.'
FAILED = 'Could not use the passkey. Use your master password or try again.'

# The system prompt: it stays open until the test ends it, the way each platform reports that end.
PROMPT = '''window.prompts = 0;
    window.openPrompt = (succeed, ends) => new Promise((resolve, reject) => {
        window.prompts++;
        window.endPrompt = how => how === 'success' ? resolve(succeed()) : reject(ends[how]);
    });
'''
WEB = PROMPT + '''const get = navigator.credentials.get.bind(navigator.credentials);
    const notAllowed = new DOMException('Timed out or not allowed', 'NotAllowedError');
    navigator.credentials.get = options => localStorage.getItem('fixture.hold')
        ? window.openPrompt(() => get(options), { timeout: notAllowed, cancel: notAllowed, lockout: notAllowed,
            broken: new DOMException('Broken', 'UnknownError') })
        : get(options);'''
ANDROID = PROMPT + '''window.androidBridge = {};
    const secret = { secret: btoa(String.fromCharCode(...Array(32).fill(7))) };
    const rejection = code => Object.assign(new Error('Device authentication cancelled or unavailable'), { code });
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings',
         'autofillTarget','vaultUnlock','removeVaultUnlock']
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async (plugin, method, options) => {
            if (method !== 'vaultUnlock') return {supported:true,enabled:true,changes:[]};
            return options.enroll ? secret : window.openPrompt(() => secret, { timeout: rejection('closed'),
                cancel: rejection('closed'), lockout: rejection('lockout'), broken: rejection() });
        } };''' + STORE
WINDOWS = PROMPT + '''globalThis.isTauri = true;
    globalThis.__TAURI_INTERNALS__ = { transformCallback: () => 1, async invoke(command, args) {
        if (command === 'legacy_available') return false;
        if (command === 'sign_in_google') return TOKEN;
        if (command === 'hello_enroll') {
            return { credentialId: 'C'.repeat(43), protected: [8, 0, 2], secret: Array(32).fill(7) };
        }
        if (command === 'hello_assert') return window.openPrompt(() => Array(32).fill(7), {
            timeout: 'passkey.windowsCanceled', cancel: 'passkey.windowsCanceled', lockout: 'passkey.lockout',
            broken: 'passkey.failed' });
        if (command === 'read_store') return JSON.parse(localStorage.getItem('fixture.store')
            || '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}');
        if (command === 'write_store') {
            localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
            return true;
        }
        return 1;
    } };'''


def prompts(page, count):
    page.wait_for_function('count => window.prompts === count', arg=count, timeout=20000)


def end(page, how):
    page.evaluate('how => window.endPrompt(how)', how)


def both_choices(page, count):
    """The button and the password field are on the same screen, and nothing opens the prompt again by itself."""
    expect(page.locator('#unlock-splash')).to_be_hidden()
    expect(page.locator('#passkey-unlock')).to_be_visible()
    expect(page.locator('#passkey-unlock')).to_be_enabled()
    expect(page.locator('#passkey-unlock')).to_have_text('Use fingerprint')
    expect(page.locator('#master')).to_be_visible()
    expect(page.locator('#unlocked')).to_be_hidden()
    page.evaluate('''() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
    }''')
    page.wait_for_timeout(400)
    assert page.evaluate('window.prompts') == count
    expect(page.locator('#unlock-splash')).to_be_hidden()


def waiting(page):
    """The password can be typed while the prompt is open, and the same button ends the prompt."""
    expect(page.locator('#unlock-splash')).to_be_hidden()
    expect(page.locator('#master')).to_be_visible()
    expect(page.locator('#passkey-unlock')).to_be_enabled()
    expect(page.locator('#passkey-unlock')).to_have_text('Cancel fingerprint')
    expect(page.locator('#unlocked')).to_be_hidden()


def unlocked(page):
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)


def run(page, platform):
    errors = []
    page.set_default_timeout(10000)
    page.on('pageerror', lambda error: errors.append(str(error)))
    notice = page.locator('#notice')
    button = page.locator('#passkey-unlock')
    choose_new(page)
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    unlocked(page)
    if not page.locator('#profile-settings').is_visible():  # On a laptop, the gear is on every page.
        page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#biometric-switch').click()
    confirm_master(page, MASTER)
    expect(page.locator('#biometric-switch')).to_be_checked(timeout=20000)

    # The app opens the prompt once. A failed read reports nothing, so the prompt stays for the next try.
    page.evaluate("localStorage.setItem('fixture.hold', 'yes')")
    page.reload()
    prompts(page, 1)
    page.wait_for_timeout(1000)
    waiting(page)
    assert page.evaluate('window.prompts') == 1
    end(page, 'success')
    unlocked(page)

    page.reload()
    prompts(page, 1)
    end(page, 'timeout')
    both_choices(page, 1)
    expect(notice).to_be_hidden()
    button.click()
    prompts(page, 2)
    waiting(page)
    end(page, 'cancel')
    both_choices(page, 2)
    expect(notice).to_be_hidden()
    # The system refuses at once while it is locked. A browser does not tell the page why.
    for count in (3, 4):
        button.click()
        prompts(page, count)
        end(page, 'lockout')
        both_choices(page, count)
        if platform == 'web':
            expect(notice).to_be_hidden()
        else:
            expect(notice).to_have_text(LOCKOUT)
    button.click()
    prompts(page, 5)
    end(page, 'success')
    unlocked(page)

    # Any other failure says so, and the password works next to the button.
    page.reload()
    prompts(page, 1)
    end(page, 'broken')
    both_choices(page, 1)
    expect(notice).to_have_text(FAILED)
    page.locator('#master').fill(MASTER)
    page.locator('#master').press('Enter')
    unlocked(page)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#unlocked')).to_be_hidden()
    both_choices(page, 1)
    button.click()
    prompts(page, 2)
    end(page, 'success')
    unlocked(page)
    assert not errors, errors
    print(f'Unlock on {platform}: failed read, timeout, cancel, lockout and retry passed', flush=True)


def open_web(browser, url):
    context = browser.new_context(viewport={'width': 390, 'height': 844})
    context.add_init_script(WEB)
    page = context.new_page()
    devtools = context.new_cdp_session(page)
    devtools.send('WebAuthn.enable')
    devtools.send('WebAuthn.addVirtualAuthenticator', {'options': {
        'protocol': 'ctap2', 'ctap2Version': 'ctap2_1', 'transport': 'internal', 'hasResidentKey': True,
        'hasUserVerification': True, 'hasPrf': True, 'isUserVerified': True, 'automaticPresenceSimulation': True}})
    page.goto(url.replace('127.0.0.1', 'localhost'))
    return page


def open_android(browser, url):
    page = browser.new_context(viewport={'width': 390, 'height': 844}).new_page()
    page.add_init_script(ANDROID)
    page.goto(url)
    return page


def open_windows(browser, url):
    email = f'hello-{uuid.uuid4().hex[:8]}@example.test'
    token = json.dumps({'sub': email, 'email': email, 'email_verified': True})
    request = Request(
        f'http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}',
        json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
        headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'}, method='PATCH')
    with urlopen(request, timeout=10) as response:
        assert response.status == 200
    context = browser.new_context(viewport={'width': 980, 'height': 700})
    context.add_init_script(WINDOWS.replace('TOKEN', json.dumps(token)))
    page = context.new_page()
    page.goto(url)
    page.locator('#google-sign-in').click()
    expect(page).to_have_url(url, timeout=20000)
    no_vault_here(page)
    return page


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


windows = '--windows' in sys.argv
directory = ROOT / ('dist-emulator' if windows else 'dist')
with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=directory)) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    address = f'http://127.0.0.1:{server.server_port}/'
    try:
        with sync_playwright() as runner:
            chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
            if windows:
                run(open_windows(chromium, address), 'windows')
            else:
                run(open_web(chromium, address), 'web')
                run(open_android(chromium, address), 'android')
            chromium.close()
    finally:
        server.shutdown()
