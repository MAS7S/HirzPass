"""Run after npm run build: python3 web/tests/settings-ui.py (Playwright + Chromium)."""
import json
import os
import sys
import uuid
from urllib.request import Request, urlopen
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'


def settings(page):
    if page.locator('#security-settings').evaluate('(d) => d.open'):
        return
    if not page.locator('#profile-settings').is_visible():
        page.locator('[data-tab=profile]').click()
    page.locator('#profile-settings').click()
    expect(page.locator('#security-settings')).to_be_visible()


def close_settings(page):
    page.locator('#security-settings [data-close]').click()
    expect(page.locator('[data-tab=home]')).to_have_attribute('aria-current', 'page')


def session_sheet(page, *, account):
    """Sign out and Delete share one sheet; it only hands off to the existing flows."""
    sheet = page.locator('#session-sheet')
    submit = page.locator('#session-sheet-submit')
    vault = sheet.locator('[value=vault]')
    other = sheet.locator('[value=account]')
    for trigger, title, labels in [
        ('settings-sign-out', 'Sign out', ('Sign out of vault', 'Sign out of account')),
        ('settings-delete', 'Delete', ('Delete vault', 'Delete account')),
    ]:
        row = page.locator(f'#{trigger}')
        expect(row).to_have_text(title)
        row.click()
        expect(sheet.locator('h2')).to_have_text(title)
        expect(sheet.locator('p')).to_have_count(0)
        expect(vault).to_be_checked()
        expect(vault).to_be_focused()
        expect(submit).to_have_text(labels[0])
        if account:
            for direction, forward, back in [('ltr', 'ArrowRight', 'ArrowLeft'), ('rtl', 'ArrowLeft', 'ArrowRight')]:
                page.evaluate('(dir) => { document.documentElement.dir = dir; }', direction)
                page.keyboard.press(forward)
                expect(other).to_be_checked()
                expect(submit).to_have_text(labels[1])
                # The pill must settle exactly over the selected segment.
                page.wait_for_function('''() => {
                    const track = document.querySelector('.segmented');
                    const pill = getComputedStyle(track, '::before');
                    const shift = new DOMMatrix(pill.transform).m41;
                    const sign = document.documentElement.dir === 'rtl' ? -1 : 1;
                    return Math.abs(shift - sign * parseFloat(pill.width)) < 1;
                }''')
                page.keyboard.press(back)
                expect(vault).to_be_checked()
                expect(submit).to_have_text(labels[0])
            page.evaluate("document.documentElement.dir = 'ltr'")
        else:
            expect(other).to_be_disabled()
        page.keyboard.press('Escape')
        expect(sheet).to_be_hidden()
        row.click()
        page.mouse.click(5, 5)
        expect(sheet).to_be_hidden()
        expect(page.locator('#security-settings')).to_be_visible()
    page.locator('#settings-delete').click()
    page.keyboard.press('Enter')
    expect(sheet).to_be_hidden()
    expect(page.locator('#delete-vault-dialog [name=master]')).to_have_value('')
    expect(page.locator('#delete-vault-dialog [name=confirm]')).not_to_be_checked()
    page.locator('#delete-vault-dialog [data-close]').click()
    if account:
        page.locator('#settings-delete').click()
        other.check()
        submit.click()
        expect(page.locator('#delete-account-form [name=confirm]')).not_to_be_checked()
        page.locator('#delete-account-dialog [data-close]').click()
    expect(page.locator('#security-settings')).to_be_visible()


def run(browser, url, android=False):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, accept_downloads=True)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    if android:
        page.add_init_script('''window.androidBridge = {};
            window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
                ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener']
                .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
                nativeCallback: () => 'fixture-listener',
                nativePromise: async () => ({supported:true,enabled:true,changes:[]}) };''')
    page.goto(url)
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)

    for size in [(390, 844), (360, 640), (412, 915), (1280, 800)]:
        page.set_viewport_size({'width': size[0], 'height': size[1]})
        for tab, count in [('browse', 9), ('tools', 4)]:
            page.locator(f'[data-tab={tab}]').click()
            expect(page.locator('.app-bar')).to_be_hidden()
            expect(page.locator('#vault-header-bar')).to_be_hidden()
            expect(page.locator('#shared-empty-import')).to_be_hidden()
            expect(page.locator('#workspace-heading')).to_have_text(tab.title())
            expect(page.locator('#workspace-heading')).to_have_css('color', 'rgb(255, 255, 255)')
            expect(page.locator('#main')).to_have_css('background-color', 'rgb(0, 0, 0)')
            expect(page.locator(f'#{tab}-panel button')).to_have_count(count)
            screenshots = os.getenv('HIRZ_UI_SCREENSHOTS')
            if screenshots and size == (390, 844) and not android:
                Path(screenshots).mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(Path(screenshots) / f'{tab}.png'))
            if tab == 'browse':
                panel = page.locator('#browse-panel')
                expect(panel).to_have_css('background-color', 'rgb(17, 17, 20)')
                bounds = panel.bounding_box()
                nav_bounds = page.locator('#sidebar').bounding_box()
                assert bounds['x'] == 0 and bounds['width'] == size[0], (size, bounds)
                assert abs(bounds['y'] + bounds['height'] - nav_bounds['y']) <= 1, (size, bounds, nav_bounds)
                for card in page.locator('#browse-panel button').all():
                    expect(card).to_have_css('background-color', 'rgb(34, 34, 40)')
                    expect(card).to_have_css('color', 'rgb(255, 255, 255)')
                assert panel.evaluate('(p) => getComputedStyle(p).gridTemplateColumns.split(" ").length') == 2
                trash = page.locator('#browse-panel button').last
                box = trash.bounding_box()
                nav = page.locator('#sidebar').bounding_box()
                assert box['y'] + box['height'] <= nav['y'], (size, box, nav)
    page.set_viewport_size({'width': 390, 'height': 844})
    page.locator('[data-tab=profile]').click()
    assert page.locator('.profile-menu button').all_text_contents() == ['Switch account', 'Settings', 'Lock app', 'Log out']
    expect(page.locator('#profile-avatar')).to_be_visible()
    expect(page.locator('#active-account')).to_be_visible()
    expect(page.locator('.app-bar button').filter(visible=True)).to_have_count(1)
    expect(page.locator('.app-bar button').filter(visible=True)).to_have_attribute('id', 'cloud')
    expect(page.locator('.app-bar select')).to_have_count(0)
    expect(page.locator('#profile-logout')).to_be_disabled()  # No signed-in account in a local vault.
    page.locator('#cloud').click()
    expect(page.locator('#sync')).to_be_visible()
    page.locator('#sync [data-close]').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#locked')).to_be_visible()
    page.locator('#master').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
    settings(page)
    expect(page.locator('#settings-language')).to_have_count(1)
    group = page.locator('#settings-import').locator('..')
    assert group.locator('button').all_text_contents() == ['Import', 'Export']
    session_sheet(page, account=False)
    card = page.locator('.device-backup')
    expect(card.locator('p')).to_have_count(0)
    expect(card.locator('button')).to_have_count(1)
    expect(card.locator('button')).to_have_text('Choose folder')
    for trigger, dialog in [('rename-vault', 'rename-vault-dialog'), ('change-master', 'change-master-dialog'),
                            ('settings-sign-out', 'session-sheet'), ('settings-delete', 'session-sheet'),
                            ('reset-recovery', 'recovery-reset-dialog'),
                            ('open-mfa-settings', 'mfa-dialog'), ('fill-settings', 'autofill-settings'),
                            ('open-authenticator', 'authenticator-settings'),
                            ('settings-import', 'import-passwords-dialog')]:
        if not page.locator(f'#{trigger}').is_visible():
            continue
        for system_back in ([False, True] if android else [False]):
            page.locator(f'#{trigger}').click()
            expect(page.locator(f'#{dialog}')).to_be_visible()
            if system_back:
                # A native back event must work even when no control has focus.
                page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
            else:
                page.locator(f'#{dialog} [data-close]').first.click()
            expect(page.locator(f'#{dialog}')).to_be_hidden()
            assert page.locator('#security-settings').evaluate('(d) => d.open')
            assert page.locator('#security-settings').evaluate('(d) => d.matches(":modal")')
    if android:
        page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
        expect(page.locator('#security-settings')).to_be_hidden()
        expect(page.locator('[data-tab=home]')).to_have_attribute('aria-current', 'page')
        assert not errors, errors
        context.close()
        return

    # Import real plaintext files, then round-trip an authenticated encrypted backup.
    for name, data in [('chrome.csv', b'name,url,username,password\nChrome fixture,https://example.test,user,secret\n'),
                       ('bitwarden.json', json.dumps({'encrypted':False, 'items':[{'type':1,'name':'Bitwarden fixture','login':{'username':'user','password':'secret'}}]}).encode())]:
        page.locator('#settings-import').click()
        page.locator('#import-passwords-file').set_input_files({'name':name,'mimeType':'text/plain','buffer':data})
        expect(page.locator('#import-preview')).to_be_visible()
        page.locator('#import-confirm-btn').click()
        expect(page.locator('#import-passwords-dialog')).to_be_hidden()
        assert page.locator('#security-settings').evaluate('(d) => d.open')
    with page.expect_download() as download:
        page.locator('#settings-export').click()
    snapshot = download.value.path().read_bytes()
    assert b'Chrome fixture' not in snapshot
    page.locator('#settings-import').click()
    page.locator('#import-passwords-file').set_input_files({'name':'backup.json','mimeType':'application/json','buffer':snapshot})
    expect(page.locator('#import-backup-password')).to_be_visible()
    expect(page.locator('#import-format-field')).to_be_hidden()
    page.locator('#import-backup-password').fill('wrong password')
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-form .form-message')).not_to_have_text('')
    expect(page.locator('#import-passwords-dialog')).to_be_visible()
    page.locator('#import-backup-password').fill(MASTER)
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-dialog')).to_be_hidden(timeout=20000)
    close_settings(page)
    expect(page.locator('#records')).to_contain_text('Chrome fixture')
    expect(page.locator('#records')).to_contain_text('Bitwarden fixture')
    settings(page)
    page.locator('#settings-sign-out').click()
    page.locator('#session-sheet-submit').click()
    expect(page.locator('#unlocked')).to_be_hidden()
    expect(page.locator('#forget-vault-dialog')).to_be_visible()
    page.locator('#forget-vault-dialog [data-close]').first.click()
    expect(page.locator('#locked')).to_be_visible()
    assert not errors, errors
    context.close()


def account_actions(browser, url):
    email = f'profile-{uuid.uuid4().hex[:8]}@example.test'
    password = 'Account fixture password for Hirz'
    with browser.new_context(viewport={'width': 390, 'height': 844}) as context:
        page = context.new_page()
        page.goto(url + 'auth.html')
        form = page.locator('#email-sign-in')
        form.locator('[name=email]').fill(email)
        form.locator('[name=password]').fill(password)
        form.get_by_role('button', name='Create sync account').click()
        expect(page.locator('#auth-error')).to_contain_text('verification link', timeout=20000)
        with urlopen('http://127.0.0.1:9099/emulator/v1/projects/demo-password-vault/oobCodes', timeout=10) as response:
            codes = json.load(response)['oobCodes']
        link = next(code['oobLink'] for code in codes if code['email'] == email)
        with urlopen(link, timeout=10) as response:
            assert response.status == 200
        request = Request(
            f'http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}',
            json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
            headers={'Authorization':'Bearer owner','Content-Type':'application/json'}, method='PATCH')
        with urlopen(request, timeout=10) as response:
            assert response.status == 200

        def sign_in():
            form.locator('[name=email]').fill(email)
            form.locator('[name=password]').fill(password)
            form.get_by_role('button', name='Sign in', exact=True).click()
            expect(page).to_have_url(url, timeout=20000)

        sign_in()
        page.locator('#cloud').click()
        page.locator('#sync [data-close]').click()
        page.locator('#master').fill(MASTER)
        page.locator('#master-confirm').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]').click()
        expect(page.locator('#active-account')).to_have_text(email)
        expect(page.locator('#active-account')).to_have_css('color', 'rgb(244, 244, 246)')
        assert page.locator('.profile-menu button').all_text_contents() == ['Switch account', 'Settings', 'Lock app', 'Log out']
        expect(page.locator('.app-bar button').filter(visible=True)).to_have_count(1)
        screenshots = os.getenv('HIRZ_UI_SCREENSHOTS')
        if screenshots:
            Path(screenshots).mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(Path(screenshots) / 'profile.png'))
        page.locator('#cloud').click()
        expect(page.locator('#sync')).to_be_visible()
        page.locator('#sync [data-close]').click()
        page.locator('#profile-settings').click()
        expect(page.locator('#security-settings')).to_be_visible()
        expect(page.locator('#settings-language')).to_have_count(1)
        session_sheet(page, account=True)
        close_settings(page)
        page.locator('[data-tab=profile]').click()
        page.locator('#profile-lock').click()
        expect(page.locator('#locked')).to_be_visible()
        page.locator('#master').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]').click()
        page.locator('#switch-account').click()
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        sign_in()
        page.locator('#master').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        settings(page)
        page.locator('#settings-sign-out').click()
        page.locator('#session-sheet [value=account]').check()
        page.locator('#session-sheet-submit').click()
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        page.goto(url)
        expect(page.locator('#unlocked')).to_be_hidden()
        expect(page.locator('#access-sign-in')).to_be_visible()
    print('Profile: authenticated Switch account, Settings, Lock app, Log out and cloud button passed')


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


accounts_only = '--accounts' in sys.argv
with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=ROOT / ('dist-emulator' if accounts_only else 'dist'))) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as runner:
            browser = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM', '/usr/bin/chromium'))
            url = f'http://127.0.0.1:{server.server_port}/'
            if accounts_only:
                account_actions(browser, url)
            else:
                run(browser, url)
                run(browser, url, android=True)
                print('Settings imports, nested navigation, Android back events and overview layouts passed')
            browser.close()
    finally:
        server.shutdown()
