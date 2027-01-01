"""Every vault has its own settings: two vaults and two accounts on one device, with different settings, a vault from
before it had its own, and what stays after deleting one. In the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/vault-settings.py [web] [android] [windows]
"""
import json
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import PLATFORMS, SECOND_MASTER, WITHOUT_SETTINGS, Device
from extension_browser import MASTER, choose_new, confirm_master, create_user, serve, vault_to_delete

# A new vault: every optional switch is off except the authenticator, and every built-in protection is on.
DEFAULTS = {
    'autolock-minutes': '5', 'lock-on-hide': False, 'clipboard-seconds': '15', 'allow-screenshots': False,
    'hide-identifiers': False, 'site-icons': False, 'authenticator-switch': True, 'totp-verification': True,
    'biometric-switch': False, 'chrome-autofill': False, 'brave-autofill': False,
}
# What a vault from before used when nobody had changed a thing except the lock timer.
EARLIER = {**DEFAULTS, 'autolock-minutes': '15', 'lock-on-hide': True, 'site-icons': True}
READ = '''ids => Object.fromEntries(ids.map(id => {
    const control = document.getElementById(id);
    return [id, control.type === 'checkbox' ? control.checked : control.value];
}))'''
ENTRIES = '''async () => {
    const pick = vaults => Object.fromEntries(vaults.map(item => [item.name,
        { settings: item.settings, key: Boolean(item.passkey), backup: Boolean(item.deviceBackup) }]));
    if (globalThis.isTauri) return pick(JSON.parse(localStorage.getItem('fixture.store')).data.vaults);
    const db = await new Promise(resolve => { const opening = indexedDB.open('password-vault');
        opening.onsuccess = () => resolve(opening.result); });
    const all = await new Promise(resolve => { const reading = db.transaction('vaults').objectStore('vaults').getAll();
        reading.onsuccess = () => resolve(reading.result); });
    db.close();
    return pick(all);
}'''


def entries(device):
    """What is saved for each vault on this device."""
    return device.page.evaluate(ENTRIES)


def open_settings(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    # These two show on a page of their own, which only Android has.
    page.evaluate("document.querySelector('#fill-settings').onclick()")
    page.evaluate("document.querySelector('#autofill-settings').close()")


def close_settings(page):
    page.locator('#security-settings [data-close]').first.click()


def settings(device):
    open_settings(device.page)
    seen = device.page.evaluate(READ, list(DEFAULTS))
    close_settings(device.page)
    return seen


def change(device, wanted, master=None):
    """Changes the settings the way a person does. The ones on other pages get the same event."""
    page = device.page
    open_settings(page)
    for name, value in wanted.items():
        control = page.locator(f'#{name}')
        if isinstance(value, str):
            control.select_option(value)
        elif name in ('biometric-switch', 'allow-screenshots') and value:
            by_device = name == 'allow-screenshots' and page.locator('#biometric-switch').is_checked()
            control.click()
            if by_device:  # The device answers at once here, so the box never opens.
                expect(page.locator('#master-prompt')).to_be_hidden()
            else:
                confirm_master(page, master)
            expect(control).to_be_checked(timeout=20000)
        elif control.is_visible():
            control.click()
        else:
            control.evaluate('control => control.click()')
    seen = page.evaluate(READ, list(DEFAULTS))
    assert {name: seen[name] for name in wanted} == wanted, seen
    close_settings(page)


def lock(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked')


def new_vault(device, name, master, first=False):
    page = device.page
    if not first:
        page.locator('#accounts-open').click()
        page.locator('#new-vault').click()
    choose_new(page)
    page.locator('#vault-name').fill(name)
    device.create_vault(master)


def open_vault(device, name, master=None):
    """Without a password the fingerprint of the vault opens it, without another step."""
    page = device.page
    if page.locator('#profile-field').is_visible():
        page.locator('#profile-field').click()
        page.locator('#vault-picker').get_by_role('button', name=name).click()
    if master:
        device.unlock(master)
    device.unlocked()


def delete_vault(page, master):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#settings-delete').click()
    page.locator('#session-sheet-submit').click()
    page.locator('#delete-vault-dialog [name=confirm]').check()
    page.locator('#delete-vault-dialog button.danger').click()
    confirm_master(page, master, vault_to_delete(page))
    expect(page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked', timeout=20000)


def calls(page, *names):
    return [item for item in json.loads(page.evaluate("localStorage.getItem('fixture.calls') || '[]'")) if item[0] in names]


def leave(page):
    """Another app covers this one, and then it comes back. Returns whether the vault stayed open meanwhile."""
    show = '''hidden => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event('visibilitychange'));
        return document.querySelector('#shell').dataset.view === 'unlocked'; }'''
    stayed = page.evaluate(show, True)
    if page.evaluate('Boolean(globalThis.isTauri)'):
        # In the Windows app only the window knows when the user has left.
        assert stayed, 'A covered window must not lock on Windows'
        page.evaluate("fixtureEmit('hirz-left')")
        stayed = page.evaluate("document.querySelector('#shell').dataset.view === 'unlocked'")
    page.evaluate(show, False)
    return stayed


def leaves_the_page_alone(page):
    """With the switch off, coming back changes nothing, also when the server fails to answer just then."""
    page.locator('[data-tab=home]:visible').click()
    page.locator('#add:visible, #empty-add:visible').first.click()
    page.locator('.sheet-action[data-create-item=password]').click()
    title = page.locator('#editor [name=title]')
    title.fill('Half written')
    failing = '**/securetoken.googleapis.com/**'
    page.context.route(failing, lambda route: route.fulfill(
        status=500, json={'error': {'code': 500, 'message': 'INTERNAL'}}, headers={'Access-Control-Allow-Origin': '*'}))
    with page.expect_response(failing):
        assert leave(page)
    page.wait_for_timeout(1500)
    expect(page.locator('#shell')).to_have_attribute('data-view', 'unlocked')
    expect(title).to_have_value('Half written')
    expect(title).to_be_visible()
    page.context.unroute(failing)
    title.fill('')
    page.locator('#editor [data-close]').first.click()
    expect(title).to_be_hidden()


def settings_on(browser, url, platform):
    native = platform != 'web'
    device = Device(browser, url, platform)
    page = device.page
    first, second = [f'{name}-{uuid.uuid4().hex[:8]}@example.test' for name in ('first', 'second')]
    for email in (first, second):
        create_user(email)
    device.sign_in_first(email=first)
    new_vault(device, 'Personal', MASTER, first=True)
    assert settings(device) == DEFAULTS, settings(device)

    # A vault from before it had its own settings keeps the ones it used: those of the account.
    lock(page)
    page.evaluate(WITHOUT_SETTINGS)
    page.evaluate("localStorage.setItem('hirz.autolock', '15')")
    page.reload()
    device.unlock(MASTER)
    assert settings(device) == EARLIER, settings(device)
    assert entries(device)['Personal']['settings']['earlier'] is True
    personal = {**EARLIER, 'clipboard-seconds': '60', 'biometric-switch': True, 'chrome-autofill': True,
                'allow-screenshots': native}
    change(device, {name: value for name, value in personal.items() if value != EARLIER[name]}, MASTER)

    # The next vault of the same account starts with the defaults, and changes nothing in the first one.
    lock(page)
    new_vault(device, 'Work', SECOND_MASTER)
    assert settings(device) == DEFAULTS, settings(device)
    saved = entries(device)
    assert saved['Work'] == {'settings': {}, 'key': False, 'backup': False}, saved['Work']
    if native:  # The permission to take pictures of the screen ends with the vault that has it.
        allowed = [options['allowed'] for _, options in calls(page, 'setCaptureAllowed', 'set_capture_allowed')]
        assert True in allowed and allowed[-1] is False, allowed
    assert leave(page), '"Lock when leaving the app" is off here'
    leaves_the_page_alone(page)
    work = {**DEFAULTS, 'autolock-minutes': '1', 'hide-identifiers': True, 'totp-verification': False}
    change(device, {name: value for name, value in work.items() if value != DEFAULTS[name]}, SECOND_MASTER)

    # The next start opens the vault that has a fingerprint, with its own settings. It never opens the other one.
    page.reload()
    device.unlocked()
    assert settings(device) == personal, settings(device)
    lock(page)
    page.locator('#profile-field').click()
    page.locator('#vault-picker').get_by_role('button', name='Work').click()
    expect(page.locator('#profile-picker')).to_have_text('Work')
    expect(page.locator('#passkey-unlock')).to_be_hidden()
    page.locator('#master').fill(MASTER)  # Nor does its password.
    page.locator('#unlock-submit').click()
    expect(page.locator('#notice, #unlock-form .form-message').filter(visible=True).first).not_to_have_text('', timeout=20000)
    expect(page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked')
    device.unlock(SECOND_MASTER)
    assert settings(device) == work, settings(device)
    lock(page)
    open_vault(device, 'Personal')
    assert settings(device) == personal, settings(device)
    assert not leave(page), 'And here it is on'
    page.reload()
    device.unlocked()  # The fingerprint opens it again.

    # Another account: again the defaults, and its changes stay its own.
    before = entries(device)
    device.switch_page()
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(second)
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(second))
    new_vault(device, 'Other', SECOND_MASTER, first=True)
    assert settings(device) == DEFAULTS, settings(device)
    other = {**DEFAULTS, 'autolock-minutes': '30', 'site-icons': True, 'authenticator-switch': True}
    change(device, {name: value for name, value in other.items() if value != DEFAULTS[name]}, SECOND_MASTER)

    # A second tab with the same vault follows, and one change does not undo another.
    if not native:
        there = Device.__new__(Device)
        there.page = device.open()
        there.page.goto(device.url)
        there.unlock(SECOND_MASTER)
        change(device, {'autolock-minutes': '1'})
        expect(there.page.locator('#autolock-minutes')).to_have_value('1')
        change(there, {'clipboard-seconds': '5'})
        expect(page.locator('#clipboard-seconds')).to_have_value('5')
        assert entries(device)['Other']['settings'].items() >= {'autolock': '1', 'clipboardDelay': '5'}.items()
        there.page.close()

    now = entries(device)
    assert {name: now[name] for name in before} == before, (before, now)
    device.switch_page()
    device.new_page_after(lambda: device.row(first).locator('button').first.click())
    device.unlocked()  # With the fingerprint of the vault that has one.
    assert settings(device) == personal, settings(device)

    # Deleting a vault deletes its settings and its fingerprint key, and leaves every other vault as it is.
    kept = {name: item for name, item in entries(device).items() if name != 'Personal'}
    page.evaluate("localStorage.removeItem('fixture.calls')")
    delete_vault(page, MASTER)
    assert entries(device) == kept, (kept, entries(device))
    if native:
        assert len(calls(page, 'removeVaultUnlock', 'hello_remove')) == 1, calls(page, 'removeVaultUnlock', 'hello_remove')
    page.reload()
    open_vault(device, 'Work', SECOND_MASTER)
    assert settings(device) == work, settings(device)
    device.close()
    print(f'Settings per vault on {platform}: two vaults, two accounts, an earlier vault and deleting passed', flush=True)


if __name__ == '__main__':
    with sync_playwright() as runner, serve('dist-emulator') as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            settings_on(chromium, address, name)
        chromium.close()
