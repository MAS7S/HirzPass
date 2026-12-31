"""A website uses the passkeys of another website of the same company, with the built extension in a real browser.

Run after `npm run build:extension:emulator`:
python3 web/tests/extension-passkeys.py
"""
import json
import os
import ssl
import subprocess
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from extension_browser import MASTER, ROOT

RP = 'example.com'
LISTED = 'https://login.example.de'
UNLISTED = 'https://example.net'
WELL_KNOWN = '/.well-known/webauthn'
# What the extension says when it refuses a request itself.
REFUSED = 'The operation either timed out or was not allowed.'
NEW_VAULT = '''
import { readFile } from 'node:fs/promises';
import init, { VaultSession } from './web/wasm/vault.js';
await init({ module_or_path: await readFile('./web/wasm/vault_bg.wasm') });
console.log(VaultSession.create(new TextEncoder().encode(process.argv[1])).headerJson());
'''
CREATE = '''rp => navigator.credentials.create({ publicKey: {
  challenge: new Uint8Array(32).fill(4), rp: { id: rp, name: 'Example' }, timeout: 20000,
  user: { id: new Uint8Array([1]), name: 'person@example.com', displayName: 'Person' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
} }).then(made => ({ id: made.id, client: JSON.parse(new TextDecoder().decode(made.response.clientDataJSON)),
  rpHash: [...new Uint8Array(made.response.getAuthenticatorData()).slice(0, 32)] }),
  error => ({ name: error.name, message: error.message }))'''
GET = '''rp => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32).fill(5), rpId: rp, timeout: 20000 } })
  .then(used => ({ id: used.id, client: JSON.parse(new TextDecoder().decode(used.response.clientDataJSON)) }),
    error => ({ name: error.name, message: error.message }))'''
# Nobody is signed in here, and a vault with changes that wait for the server is hidden then. So this one was sent.
SENT = '''() => new Promise((resolve, reject) => {
  const opening = indexedDB.open('password-vault');
  opening.onsuccess = () => {
    const change = opening.result.transaction('outbox', 'readwrite');
    change.objectStore('outbox').clear();
    change.oncomplete = () => { opening.result.close(); resolve(); };
    change.onerror = () => reject(change.error);
  };
})'''
RP_HASH = '''async rp => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rp)))]'''


class Websites(BaseHTTPRequestHandler):
    """Every website of this test. The list of the company is not where the browser first asks for it."""
    asked = []

    def do_GET(self):
        host = self.headers['Host']
        self.asked.append((host, self.path, {name.lower(): value for name, value in self.headers.items()}))
        if self.path == WELL_KNOWN and host == RP:
            self.send_response(302)
            self.send_header('Location', f'https://www.{RP}/list')
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        is_list = (host, self.path) == (f'www.{RP}', '/list')
        body = json.dumps({'origins': [LISTED]}).encode() if is_list else b'<!doctype html><title>Website</title>'
        self.send_response(200)
        self.send_header('Content-Type', 'application/json' if is_list else 'text/html')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def window_of(page):
    """The window of HirzPass over the website."""
    for _ in range(100):
        for frame in page.frames:
            if frame.url.startswith('chrome-extension://') and frame.locator('#title').is_visible():
                return frame
        page.wait_for_timeout(100)
    raise AssertionError('HirzPass did not ask')


def start(page, script):
    """Starts a request without waiting for its answer."""
    page.evaluate(f'rp => {{ window.answer = undefined; ({script})(rp).then(answer => {{ window.answer = answer; }}); }}', RP)


def answer(page):
    page.wait_for_function('window.answer', timeout=20000)
    return page.evaluate('window.answer')


def unlock(frame):
    frame.locator('#master').fill(MASTER)
    frame.locator('#verify').click()


def lists_read():
    """What HirzPass read. The browser itself asks for the same lists, but does not say that it wants JSON."""
    return [entry for entry in Websites.asked
            if entry[1] in (WELL_KNOWN, '/list') and entry[2].get('accept') == 'application/json']


def main():
    header = json.loads(subprocess.run(['node', '--input-type=module', '-e', NEW_VAULT, MASTER], cwd=ROOT,
                                       check=True, capture_output=True, text=True).stdout)
    extension = Path(os.getenv('HIRZ_EXTENSION', ROOT / 'dist-extension-emulator'))
    with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(('127.0.0.1', 0), Websites) as server:
        key, certificate = Path(folder) / 'key.pem', Path(folder) / 'certificate.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificate,
                        '-days', '2', '-subj', '/CN=test'], check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        Thread(target=server.serve_forever, daemon=True).start()
        with sync_playwright() as runner:
            chosen = os.getenv('HIRZ_CHROMIUM')
            open_browser = lambda: runner.chromium.launch_persistent_context(
                Path(folder) / 'profile', headless=True, **({'executable_path': chosen} if chosen else {'channel': 'chromium'}),
                args=['--no-sandbox', '--no-proxy-server', '--ignore-certificate-errors',
                      f'--host-resolver-rules=MAP *:443 127.0.0.1:{server.server_port}',
                      f'--disable-extensions-except={extension}', f'--load-extension={extension}'])
            try:
                # The extension moves a vault of an older version into its database when it starts.
                with open_browser() as browser:
                    worker_of(browser).evaluate("cache => chrome.storage.local.set({ 'hirz:vaultCache': cache })", {
                        'header': header, 'records': [],
                        'account': {'uid': 'person', 'email': 'person@example.com', 'cloud': 'demo-password-vault:person'}})
                with open_browser() as browser:
                    check(browser)
            finally:
                server.shutdown()


def worker_of(browser):
    """The background worker of this extension; Chromium has built-in extensions of its own."""
    for _ in range(200):
        for worker in browser.service_workers:
            if worker.evaluate('chrome.runtime.getManifest().name') == 'HirzPass':
                return worker
        browser.pages[0].wait_for_timeout(100)
    raise AssertionError('The extension worker did not start')


def check(browser):
    worker = worker_of(browser)

    # Not on the list: HirzPass asks nothing, and the browser answers with its own check.
    page = browser.new_page()
    page.goto(UNLISTED)
    start(page, CREATE)
    result = answer(page)
    assert result.get('name') and result['message'] != REFUSED, result
    assert not [frame for frame in page.frames if frame.url.startswith('chrome-extension://')]
    assert (RP, WELL_KNOWN) in [entry[:2] for entry in lists_read()], 'HirzPass did not read the list'
    page.close()

    Websites.asked.clear()
    page = browser.new_page()
    page.goto(LISTED)
    start(page, CREATE)
    frame = window_of(page)
    expect(frame.locator('#origin')).to_have_text(f'{LISTED} · {RP}')
    read = lists_read()
    assert [entry[:2] for entry in read] == [(RP, WELL_KNOWN), (f'www.{RP}', '/list')], read
    for _, _, headers in read:
        assert not headers.keys() & {'cookie', 'referer', 'origin', 'authorization'}, headers
    frame.locator('#choices button').first.click()
    expect(frame.locator('#master')).to_be_visible()
    unlock(frame)
    made = answer(page)
    assert made.get('client', {}).get('origin') == LISTED, made
    assert made['rpHash'] == page.evaluate(RP_HASH, RP)

    worker.evaluate(SENT)
    Websites.asked.clear()
    start(page, GET)
    frame = window_of(page)
    assert len(lists_read()) == 2, 'Signing in needs the list too'
    unlock(frame)
    used = answer(page)
    assert used.get('id') == made['id'] and used['client']['origin'] == LISTED, used

    # The worker may read this address and no other one. The pages of the extension may not read even this one.
    read = "url => fetch(url).then(() => 'read', error => error.name)"
    assert worker.evaluate(read, f'https://{RP}{WELL_KNOWN}') == 'read'
    assert worker.evaluate(read, f'https://{RP}/other') == 'TypeError'
    for name in ('popup.html', 'vault.html', 'passkey.html'):
        page.goto(worker.evaluate('name => chrome.runtime.getURL(name)', name))
        assert page.evaluate(read, f'https://{RP}{WELL_KNOWN}') == 'TypeError', name
    print('The websites of one company share a passkey, and any other website is left to the browser')


if __name__ == '__main__':
    main()
