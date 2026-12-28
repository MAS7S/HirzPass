"""What opens after a sign-in: the only vault at once, or the page for choosing one. And a vault that opens before the
server has answered, which closes again when the server refuses the account.

Run with the Firebase emulators, after `npm run build:emulator`: python3 web/tests/choose-vault.py [web] [android] [windows]
"""
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import PLATFORMS, SECOND_MASTER, Device, android_back
from extension_browser import MASTER, PROJECT, call, create_user, no_vault_here, serve

INVITATION = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/'
# How often the device was asked for a fingerprint or Windows Hello, since `fixture.asked` was cleared.
COUNT = """(() => {
    const note = () => localStorage.setItem('fixture.asked', String(Number(localStorage.getItem('fixture.asked') || 0) + 1));
    const native = window.Capacitor?.nativePromise, invoke = globalThis.__TAURI_INTERNALS__?.invoke, get = navigator.credentials?.get;
    if (native) window.Capacitor.nativePromise = (plugin, method, options) => { if (method === 'vaultUnlock') note(); return native(plugin, method, options); };
    if (invoke) globalThis.__TAURI_INTERNALS__.invoke = (command, args) => { if (command === 'hello_assert') note(); return invoke(command, args); };
    if (get) navigator.credentials.get = function (...args) { note(); return get.apply(this, args); };
})();"""


def invited(email, active):
    call(INVITATION + email, {'fields': {'active': {'booleanValue': active}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}},
         'PATCH', owner=True)


def run(browser, url, platform):
    email = f'choose-{uuid.uuid4().hex[:8]}@example.test'
    create_user(email)
    device = Device(browser, url, platform)
    device.context.add_init_script(COUNT)
    page = device.page
    title, choice, here = page.locator('#lock-title'), page.locator('#vault-choice'), page.locator('#vault-choice-here button')

    def asked():
        return int(page.evaluate("localStorage.getItem('fixture.asked')") or 0)

    def links():
        return page.locator('#lock-account .link:visible').all_inner_texts()

    def sign_in():
        expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
        page.evaluate("localStorage.removeItem('fixture.asked')")
        device.password(email)
        expect(page).to_have_url(device.url, timeout=20000)

    # No vault here: the page shows two ways to get one, and stays after a restart.
    page.goto(device.url + 'auth.html')
    sign_in()
    for _ in range(2):
        no_vault_here(page)
        expect(title).to_have_text('Choose a vault')
        assert choice.locator('button:visible').all_inner_texts() == ['New vault', 'Download vault']
        for hidden in ('#unlock-form', '#unlock-submit', '#create-back', '#vault-more', '#access-management'):
            expect(page.locator(hidden)).to_be_hidden()
        expect(page.locator('#lock-logout')).to_be_visible()
        assert links() == ['Switch account', 'Log out'], links()
        page.reload()
    no_vault_here(page)
    for leave in (lambda: page.locator('#create-back').click(), lambda: android_back(page)):
        page.locator('#choose-new').click()
        expect(title).to_have_text('Create your vault')
        leave()
        expect(title).to_have_text('Choose a vault')
    page.locator('#choose-download').click()  # There is none in the cloud yet.
    expect(page.locator('#notice')).to_be_visible(timeout=20000)
    expect(choice).to_be_visible()
    page.locator('#choose-new').click()
    page.locator('#vault-name').fill('Personal')
    device.create_vault(MASTER)
    device.save('First login')
    device.settings('dark', '30', MASTER)
    device.sync('Link current vault')

    # The two small buttons under the fingerprint: 23 pixels high, with 44 pixels to tap.
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(title).to_have_text('Unlock your vault')
    for name in ('unlock-new', 'download-vault'):
        button = page.locator('#' + name)
        assert button.bounding_box()['height'] == 44, button.bounding_box()
        assert button.locator('span').bounding_box()['height'] == 23
        expect(button.locator('span')).to_have_css('font-size', '10px')
    left, right = page.locator('#unlock-new').bounding_box(), page.locator('#download-vault').bounding_box()
    assert left['y'] == right['y'] and left['x'] + left['width'] <= right['x']
    assert page.locator('#passkey-unlock').bounding_box()['y'] < left['y']
    assert links() == ['Switch account', 'Log out'], links()

    # Log out keeps the vault. After the next sign-in the only vault opens with no tap.
    kept = device.vaults()
    page.locator('#lock-logout').click()
    sign_in()
    device.unlocked()
    assert asked() == 1 and device.vaults() == kept, (asked(), device.vaults())
    expect(page.locator('#records')).to_contain_text('First login')

    # With two vaults nothing opens before the choice.
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    page.locator('#unlock-new').click()
    page.locator('#vault-name').fill('Work')
    device.create_vault(SECOND_MASTER)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    page.locator('#lock-logout').click()
    sign_in()
    expect(title).to_have_text('Choose a vault', timeout=20000)
    page.wait_for_timeout(1000)
    assert sorted(here.all_inner_texts()) == ['Personal', 'Work'] and asked() == 0, (here.all_inner_texts(), asked())
    expect(choice).to_be_visible()
    here.filter(has_text='Work').click()
    expect(title).to_have_text('Unlock your vault')
    expect(page.locator('#profile-picker')).to_have_text('Work')
    expect(page.locator('#passkey-unlock')).to_be_hidden()
    android_back(page)
    expect(title).to_have_text('Choose a vault')
    assert asked() == 0
    here.filter(has_text='Personal').click()
    device.unlocked()
    assert asked() == 1
    expect(page.locator('#records')).to_contain_text('First login')

    # Another device gets the vault from the cloud, and opens it with the master password.
    other = Device(browser, url, platform)
    other.sign_in_first(email)
    no_vault_here(other.page)
    other.page.locator('#choose-download').click()
    expect(other.page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=25000)
    other.unlock(MASTER)
    assert 'First login' in other.titles()
    other.close()

    # The vault opens on this device while the server is still silent. Then the server refuses the account.
    kept = device.vaults()
    invited(email, False)
    waiting, silent = [], [True]
    device.context.route('http://127.0.0.1:8187/**', lambda route: waiting.append(route) if silent else route.continue_())
    page.reload()
    device.unlocked()
    expect(page.locator('#records')).to_contain_text('First login')
    while not waiting:  # The question is on its way.
        page.wait_for_timeout(50)
    device.unlocked()
    silent.clear()
    for route in waiting:
        route.continue_()
    expect(page).to_have_url(device.url + 'auth.html', timeout=60000)
    expect(page.locator('#auth-error')).to_contain_text('needs an invitation')
    assert device.vaults() == kept
    device.password(email)
    expect(page.locator('#auth-error')).to_contain_text('needs an invitation', timeout=20000)
    expect(page).to_have_url(device.url + 'auth.html')

    # Approved again, the vaults are still there.
    device.context.unroute_all(behavior='ignoreErrors')
    invited(email, True)
    sign_in()
    expect(title).to_have_text('Choose a vault', timeout=20000)
    assert sorted(here.all_inner_texts()) == ['Personal', 'Work'] and device.vaults() == kept
    device.close()
    print(f'Choose a vault on {platform}: none, one and several vaults, download, log out, and opening before the server answers', flush=True)


if __name__ == '__main__':
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            run(chromium, address, name)
        chromium.close()
