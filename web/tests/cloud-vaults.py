"""Several cloud vaults under one account on Web, Android, Windows and in the browser extension: linking a second vault, the page that
lists them, downloading, switching, and deleting.

Run with the Firebase emulators, after `npm run build:emulator` and `npm run build:extension:emulator`:
python3 web/tests/cloud-vaults.py [web] [android] [windows] [extension]
"""
import importlib
import os
import re
import sys
import tempfile
import time
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import MASTER, PASSWORD, PLATFORMS, SECOND_MASTER, Device
from extension_browser import ExtensionBrowser, choose_new, confirm_master, create_user, no_vault_here, serve

places = importlib.import_module('cloud-places')
documents, lock, open_vault, settings, shows = places.documents, places.lock, places.open_vault, places.settings, places.shows
CHANNEL = re.compile(r'127\.0\.0\.1:8187/')
SHOTS = os.getenv('HIRZ_UI_SCREENSHOTS')


def shot(page, name):
    if SHOTS:
        page.screenshot(path=f'{SHOTS}/{name}.png')


def vault_id(row):
    return row['fields']['vaultId']['stringValue']


def new_vault(device, name, master):
    page = device.page
    if page.locator('#accounts-open').is_visible() and not page.locator('#vault-choice').is_visible():
        page.locator('#accounts-open').click()
        page.locator('#new-vault').click()
    choose_new(page)
    page.locator('#vault-name').fill(name)
    device.create_vault(master)


def two_vaults(device):
    """The second vault is linked with the same button as the first one."""
    new_vault(device, 'Family', MASTER)
    device.save('Family item')
    device.sync('Link current vault')
    device.sync()
    lock(device.page)
    new_vault(device, 'Work', SECOND_MASTER)
    device.save('Work item')


def choose_download(page):
    """From the page for choosing a vault, or from the unlock screen."""
    page.locator('#choose-download:visible, #download-vault:visible').click()


def several(device, other, uid):
    page = device.page
    two_vaults(device)
    first = documents(f'{uid}/vault'), documents(f'{uid}/vault/header/records')
    device.sync('Link current vault')
    device.sync()
    (work,) = documents(f'{uid}/vaults')
    assert len(documents(f'{uid}/vaults/{vault_id(work)}/records')) == 1
    assert (documents(f'{uid}/vault'), documents(f'{uid}/vault/header/records')) == first, 'The first vault changed'
    family = vault_id(first[0][0])
    assert family != vault_id(work)

    # A device without a vault: neither name is known, and each row has the date and the short id.
    page = other.page
    no_vault_here(page)
    page.locator('#choose-download').click()
    rows = page.locator('#cloud-vaults-list li')
    expect(rows).to_have_count(2, timeout=20_000)
    for row, vault in zip(rows.all(), (family, vault_id(work))):
        expect(row.locator('bdi')).to_have_text(re.compile(rf'^Vault .*20\d\d · {vault[:5]}$'))
        expect(row.get_by_role('button', name='Download', exact=True)).to_be_visible()
    shot(page, f'{other.platform}-phone')
    states(other)

    left_meanwhile(other, rows)
    rows.last.get_by_role('button', name='Download').click()
    expect(page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    expect(page.locator('#lock-title')).to_have_text('Unlock your vault')
    page.locator('#master').fill(MASTER)  # Each vault has its own master password.
    page.locator('#unlock-submit').click()
    expect(page.locator('#notice')).to_be_visible(timeout=20_000)
    expect(page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked')
    other.unlock(SECOND_MASTER)
    shows(other, 'Work item')
    expect(page.locator('#records')).not_to_contain_text('Family item')
    lock(page)

    # Now one is here with its name, and the other one is not.
    choose_download(page)
    expect(rows).to_have_count(2, timeout=20_000)
    expect(rows.last.locator('bdi')).to_have_text('Work')
    expect(rows.last).to_contain_text('On this device')
    expect(rows.last.get_by_role('button')).to_have_count(0)
    shot(page, f'{other.platform}-phone-here')
    page.set_viewport_size({'width': 1280, 'height': 800})
    shot(page, f'{other.platform}-wide')
    page.set_viewport_size({'width': 390, 'height': 844})
    page.locator('#cloud-vaults [data-close]').click()
    expect(page.locator('#cloud-vaults')).to_be_hidden()
    choose_download(page)
    rows.first.get_by_role('button', name='Download').click(timeout=20_000)
    expect(page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    other.unlock(MASTER)
    shows(other, 'Family item')
    return family, vault_id(work)


def left_meanwhile(device, rows):
    """Who leaves the list during a download stays on the page that they went to."""
    page, held = device.page, []
    page.route(CHANNEL, lambda route: held.append(route))
    rows.first.get_by_role('button', name='Download').click()
    end = time.monotonic() + 20
    while not held:
        assert time.monotonic() < end, 'The download asked for nothing'
        page.wait_for_timeout(50)
    page.locator('#cloud-vaults [data-close]').click()
    page.locator('#choose-new').click()
    expect(page.locator('#lock-title')).to_have_text('Create your vault')
    page.locator('#vault-name').fill('Being typed')
    for route in held:
        route.continue_()
    page.unroute(CHANNEL)
    end = time.monotonic() + 20
    while len(device.vaults()) < 1:
        assert time.monotonic() < end, 'The download did not finish'
        page.wait_for_timeout(200)
    page.wait_for_timeout(1000)
    expect(page.locator('#lock-title')).to_have_text('Create your vault')
    expect(page.locator('#vault-name')).to_have_value('Being typed')
    page.evaluate(places.SAVED, "item => { item.cloud = undefined; item.linking = undefined; item.owner = 'demo:somebody'; }")  # Out of the way.
    page.reload()
    no_vault_here(page)
    page.locator('#choose-download').click()
    expect(rows).to_have_count(2, timeout=20_000)
    described = rows.first.get_by_role('button').evaluate('item => document.getElementById(item.getAttribute("aria-describedby")).textContent')
    assert described == rows.first.locator('bdi').text_content(), described


def states(device):
    """No connection when the page opens, and the list by itself when it is back."""
    page = device.page
    state, rows = page.locator('#cloud-vaults-state'), page.locator('#cloud-vaults-list li')
    page.locator('#cloud-vaults [data-close]').click()
    # The page opens after a first answer that there are several, so the connection goes after that.
    page.evaluate('''() => { const open = HTMLDialogElement.prototype.showModal;
        HTMLDialogElement.prototype.showModal = function () { open.call(this); if (this.id === 'cloud-vaults') window.opened?.(); }; }''')
    page.evaluate("() => { window.opened = () => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }); }")
    page.locator('#choose-download').click()
    expect(state).to_contain_text('Connect to the internet', timeout=20_000)
    expect(page.locator('#cloud-vaults-retry')).to_be_hidden()
    expect(rows).to_have_count(0)
    shot(page, f'{device.platform}-offline')
    page.evaluate("delete window.opened; delete navigator.onLine; window.dispatchEvent(new Event('online'))")
    expect(rows).to_have_count(2, timeout=20_000)
    expect(state).to_be_hidden()


def errors(device, uid):
    """The server takes its time and then cannot answer: the text, the message, and a button that asks again."""
    page, held, broken = device.page, [], []
    lock(page)
    page.route(CHANNEL, lambda route: route.abort() if broken else held.append(route))
    choose_download(page)
    expect(page.locator('#cloud-vaults-state')).to_have_text('Loading your cloud vaults…')
    shot(page, f'{device.platform}-loading')
    broken.append(True)
    for route in held:
        route.abort()
    retry = page.locator('#cloud-vaults-retry')
    expect(retry).to_be_visible(timeout=30_000)
    expect(page.locator('#cloud-vaults-form .form-message')).to_have_text('Something went wrong. Try again.')
    expect(page.locator('#cloud-vaults-state')).to_be_hidden()
    shot(page, f'{device.platform}-error')
    page.unroute(CHANNEL)
    rows = page.locator('#cloud-vaults-list li')
    for _ in range(20):  # After a lost connection Firestore refuses at once for a while.
        if retry.is_visible():
            retry.click()
        expect(page.locator('#cloud-vaults-state')).to_be_hidden(timeout=30_000)
        if rows.count():
            break
        page.wait_for_timeout(3000)
    expect(rows).to_have_count(2)
    expect(rows.get_by_text('On this device')).to_have_count(2)
    page.locator('#cloud-vaults [data-close]').click()

    # With no cloud vault left there is the text that a download always had.
    for vault in documents(f'{uid}/vaults'):
        places.delete(f'{uid}/vaults/{vault_id(vault)}')
    places.delete(f'{uid}/vault/header')
    choose_download(page)
    expect(page.locator('#cloud-vaults-state')).to_contain_text('No cloud vault is saved', timeout=20_000)
    expect(rows).to_have_count(0)
    shot(page, f'{device.platform}-empty')
    page.locator('#cloud-vaults [data-close]').click()


def switching(device, other):
    """Both devices go from one vault to the other. Changes reach the same vault only."""
    device.unlocked()
    lock(device.page)
    open_vault(device, 'Family', MASTER)
    device.save('From the first device')
    shows(other, 'From the first device')
    lock(other.page)
    open_vault(other, 'Work', SECOND_MASTER)
    expect(other.page.locator('#records')).not_to_contain_text('From the first device')
    lock(device.page)
    open_vault(device, 'Work', SECOND_MASTER)
    other.save('Back in the second')
    shows(device, 'Back in the second')
    expect(device.page.locator('#records')).not_to_contain_text('Family item')


def open_delete(page, scope):
    settings(page)
    page.locator('#settings-delete').click()
    page.locator('#session-sheet-submit').click()
    dialog = page.locator('#delete-vault-dialog')
    expect(dialog).to_be_visible()
    offered = dialog.locator('option').evaluate_all('all => all.filter(item => !item.disabled).map(item => item.value)')
    assert offered == ['local', 'cloud', 'both'], offered
    dialog.locator('[name=scope]').select_option(scope)
    dialog.locator('[name=confirm]').check()
    dialog.get_by_role('button', name='Delete vault').click()
    expect(page.locator('#master-prompt-vault')).to_be_visible()


def edit(device, title, next_title):
    page = device.page
    page.locator('[data-tab=home]:visible').click()
    page.locator('#records article').filter(has_text=title).locator('.more-item').click()
    page.get_by_role('button', name='Edit', exact=True).click()
    page.locator('#editor [name=title]').fill(next_title)
    page.get_by_role('button', name='Save account').click()
    expect(page.locator('#records')).to_contain_text(next_title)


def names_to_type(device):
    """What nobody sees in a name does not count, and a vault without a name has none to type."""
    page = device.page
    for name in ('My  \u200fsafe', ''):
        new_vault(device, name, MASTER)
        settings(page)
        page.locator('#settings-delete').click()
        page.locator('#session-sheet-submit').click()
        page.locator('#delete-vault-dialog [name=confirm]').check()
        page.locator('#delete-vault-dialog').get_by_role('button', name='Delete vault').click()
        if name:
            expect(page.locator('#master-prompt button[type=submit]')).to_be_disabled()
        else:
            expect(page.locator('#master-prompt')).to_be_visible()
            expect(page.locator('#master-prompt-vault')).to_be_hidden()
        confirm_master(page, MASTER, 'My safe' if name else None)
        expect(page.locator('#shell')).to_have_attribute('data-view', 'locked', timeout=25_000)


def deletion(browser, url, platform):
    """A further cloud vault is deleted after its exact name and the master password, and nothing of another one goes with it."""
    email = f'vaults-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device, other = (Device(browser, url, platform, regular_sync=False) for _ in range(2))
    device.sign_in_first(email)
    other.sign_in_first(email)
    two_vaults(device)
    device.sync('Link current vault')
    device.sync()
    work = vault_id(documents(f'{uid}/vaults')[0])
    choose_download(other.page)
    other.page.locator('#cloud-vaults-list li').last.get_by_role('button', name='Download').click(timeout=20_000)
    expect(other.page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    other.unlock(SECOND_MASTER)
    shows(other, 'Work item')
    everything = lambda place: (documents(f'{uid}/{place.rpartition("/")[0]}'), documents(f'{uid}/{place}/records'))
    first, second = everything('vault/header'), everything(f'vaults/{work}')

    page = device.page
    open_delete(page, 'both')
    name, submit = page.locator('#master-prompt [name=vault]'), page.locator('#master-prompt button[type=submit]')
    password = page.locator('#master-prompt [name=password]')
    expect(page.locator('#master-prompt-help')).to_contain_text('Work')
    password.fill('Not the master password')
    for wrong in ('', 'work', 'Wor', 'Work 2', 'Family'):
        name.fill(wrong)
        expect(submit).to_be_disabled()
    password.press('Enter')
    expect(page.locator('#master-prompt')).to_be_visible()
    name.fill('Work')
    expect(submit).to_be_enabled()
    shot(page, f'{platform}-delete')
    page.set_viewport_size({'width': 1280, 'height': 800})
    shot(page, f'{platform}-delete-wide')
    page.set_viewport_size({'width': 390, 'height': 844})
    submit.click()
    expect(page.locator('#master-prompt .form-message')).not_to_be_empty(timeout=20_000)
    assert everything(f'vaults/{work}') == second
    password.fill(SECOND_MASTER)
    expect(submit).to_be_enabled()
    submit.click()
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked', timeout=25_000)
    assert everything(f'vaults/{work}') == ([], [])
    assert everything('vault/header') == first, 'The first vault changed'
    assert [row['name'].split('/')[-1] for row in documents(f'{uid}/deletedVaults')] == [work]
    # The other device hears of it and lets its copy go.
    expect(other.page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked', timeout=20_000)
    expect(other.page.locator('#vault-choice')).to_be_visible(timeout=20_000)
    assert other.vaults() == []
    assert len(device.vaults()) == 1
    device.unlock(MASTER)
    device.save('After the deletion')
    device.sync()

    # A deletion that stopped half way is finished from the vault itself. The copy of this device can stay.
    lock(page)
    new_vault(device, 'Third', SECOND_MASTER)
    device.save('Third item')
    device.sync('Link current vault')
    device.sync()
    (row,) = documents(f'{uid}/vaults')
    third = vault_id(row)
    choose_download(other.page)
    other.page.locator('#cloud-vaults-list li').last.get_by_role('button', name='Download').click(timeout=20_000)
    expect(other.page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    other.unlock(SECOND_MASTER)
    shows(other, 'Third item')
    device.save('Often')
    edit(device, 'Often', 'Often changed')
    edit(device, 'Often changed', 'Often changed twice')
    shows(other, 'Often changed twice')
    lock(other.page)
    places.call(f'{places.USERS}{uid}/vaults/{third}?updateMask.fieldPaths=deleting', {'fields': {'deleting': {'booleanValue': True}}},
                'PATCH', owner=True)
    lock(page)
    open_vault(device, 'Third', SECOND_MASTER)
    open_delete(page, 'cloud')
    confirm_master(page, SECOND_MASTER, 'Third')
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked', timeout=25_000)
    assert everything(f'vaults/{third}') == ([], [])
    open_vault(device, 'Third', SECOND_MASTER)
    shows(device, 'Third item')
    lock(page)
    open_vault(device, 'Family', MASTER)
    open_delete(page, 'both')  # The first one goes as before.
    confirm_master(page, MASTER, 'Family')
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked', timeout=25_000)
    assert documents(f'{uid}/vault') == documents(f'{uid}/vaults') == []

    # Linked again, it is the first vault now. A device that knew it in the other place downloads it from the new one.
    device.unlock(SECOND_MASTER)
    device.sync('Link current vault')
    device.sync()
    edit(device, 'Often changed twice', 'Edited after the move')  # Its items began again with the first revision.
    device.sync()
    assert [vault_id(row) for row in documents(f'{uid}/vault')] == [third] and documents(f'{uid}/vaults') == []
    choose_download(other.page)
    row = other.page.locator('#cloud-vaults-list li')
    expect(row).to_have_count(1, timeout=20_000)
    row.get_by_role('button', name='Download').click()
    expect(other.page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    other.unlock(SECOND_MASTER)
    shows(other, 'Third item')
    shows(other, 'Edited after the move')
    expect(other.page.locator('#records')).not_to_contain_text('Often')
    device.save('In the new place')
    shows(other, 'In the new place')
    edit(other, 'Edited after the move', 'Back from the other device')
    shows(device, 'Back from the other device')
    assert len(other.vaults()) == 1
    lock(device.page)
    names_to_type(device)
    device.close()
    other.close()
    print(f'Deleting a further cloud vault on {platform} passed', flush=True)


def no_second_copy(device, other, uid, work):
    """A copy with the old password is the same vault. Linking it makes no new cloud vault."""
    lock(other.page)
    other.page.evaluate(places.SAVED, 'item => { if (item.further) { delete item.cloud; delete item.further; } }')
    page, changed = device.page, 'A changed passphrase for work'
    settings(page)
    page.locator('#open-password-recovery').click()
    page.locator('#change-master').click()
    form = page.locator('#change-master-dialog')
    form.locator('[name=next]').fill(changed)
    form.locator('[name=confirm]').fill(changed)
    form.get_by_role('button', name='Change master password').click()
    expect(page.locator('#master-prompt-vault')).to_be_hidden()  # Only a deletion asks for the name.
    confirm_master(page, SECOND_MASTER)
    expect(page.locator('#locked')).to_be_visible(timeout=20_000)
    open_vault(device, 'Work', changed)
    page = other.page
    page.reload()
    expect(page.locator('#master')).to_be_visible(timeout=20_000)
    open_vault(other, 'Work', SECOND_MASTER)
    page.locator('[data-tab=home]:visible').click()
    page.locator('#cloud').click()
    page.get_by_role('button', name='Link current vault').click()
    expect(page.locator('#sync .form-message')).to_contain_text('already has a cloud vault', timeout=20_000)
    assert [vault_id(row) for row in documents(f'{uid}/vaults')] == [work]
    page.locator('#sync [data-close]').click()
    lock(page)
    choose_download(page)  # As the message says.
    page.locator('#cloud-vaults-list').get_by_role('button', name='Download').click(timeout=20_000)
    expect(page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
    other.unlock(changed)
    shows(other, 'Back in the second')
    assert len(other.vaults()) == 4  # The copy that is linked no longer stays, as it always did, and so does the one of `left_meanwhile`.


def extension(runner, browser, url):
    """The pages of the browser extension, and its background worker, which saves into the place of the open vault."""
    email = f'vaults-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device = Device(browser, url, 'web')
    device.sign_in_first(email)
    two_vaults(device)
    device.sync('Link current vault')
    device.sync()
    (first,), (further,) = documents(f'{uid}/vault'), documents(f'{uid}/vaults')
    family, work = vault_id(first), vault_id(further)
    counts = lambda: (len(documents(f'{uid}/vault/header/records')), len(documents(f'{uid}/vaults/{work}/records')))
    assert counts() == (1, 1)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        pages = ExtensionBrowser(runner, folder)
        try:
            pages.start()
            with pages.attach() as context:
                page = context.new_page()
                page.set_viewport_size({'width': 390, 'height': 600})
                page.goto(pages.url('popup.html'))
                page.add_locator_handler(page.locator('#recovery-reset-dialog'), lambda: page.locator('#recovery-later').click())
                rows = page.locator('#cloud-vaults-list li')

                def unlock(master, title):
                    expect(page.locator('#cloud-vaults')).to_be_hidden(timeout=20_000)
                    expect(page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=20_000)
                    page.locator('#master').fill(master)
                    page.locator('#unlock-submit').click()
                    expect(page.locator('#records')).to_contain_text(title, timeout=20_000)

                def worker(action, **payload):
                    return page.evaluate('message => chrome.runtime.sendMessage(message)', {'action': action, **payload})

                def worker_saves(title):
                    """As a login or passkey that a website saves: the worker uploads it, and the vault stays open."""
                    saved = worker('hirz:saveItem', title=title, username='ana', password='Private fixture value')
                    assert saved['ok'] and saved['synced'], saved
                    synced = worker('hirz:syncVault')
                    assert synced['ok'] and synced['state']['unlocked'], synced

                page.locator('#email-sign-in [name=email]').fill(email)
                page.locator('#email-sign-in [name=password]').fill(PASSWORD)
                page.locator('#email-sign-in [value=login]').click()
                page.locator('#choose-download').click(timeout=20_000)
                expect(rows).to_have_count(2, timeout=20_000)
                shot(page, 'extension-popup')
                rows.last.get_by_role('button', name='Download').click()
                unlock(SECOND_MASTER, 'Work item')
                worker_saves('From the worker into Work')
                assert counts() == (1, 2), counts()
                shows(device, 'From the worker into Work')
                expect(device.page.locator('#records')).not_to_contain_text('into Family')

                lock(page)
                choose_download(page)
                expect(rows).to_have_count(2, timeout=20_000)
                expect(rows.last).to_contain_text('On this device')
                rows.first.get_by_role('button', name='Download').click()
                unlock(MASTER, 'Family item')
                expect(page.locator('#records')).not_to_contain_text('Work item')
                worker_saves('From the worker into Family')
                assert counts() == (2, 2), counts()

                # A third one of the extension itself gets its own place, and the worker knows it at once.
                lock(page)
                page.locator('#accounts-open').click()
                page.locator('#new-vault').click()
                page.locator('#vault-name').fill('Third')
                page.locator('#master').fill(SECOND_MASTER)
                page.locator('#master-confirm').fill(SECOND_MASTER)
                page.locator('#unlock-submit').click()
                expect(page.locator('#shell')).to_have_attribute('data-view', 'unlocked', timeout=20_000)
                page.locator('#cloud').evaluate('item => item.click()')  # An empty vault in the popup has no button for it.
                page.get_by_role('button', name='Link current vault').click()
                expect(page.locator('#sync')).to_be_hidden(timeout=25_000)
                (third,) = {vault_id(row) for row in documents(f'{uid}/vaults')} - {work}
                worker_saves('From the worker into Third')
                assert len(documents(f'{uid}/vaults/{third}/records')) == 1
                assert counts() == (2, 2), counts()

                # An older one that was opened last stays the vault for websites, with its own time to lock.
                def state(**expected):
                    deadline = time.monotonic() + 10
                    while {name: (found := worker('hirz:getState')['state'])[name] for name in expected} != expected:
                        assert time.monotonic() < deadline, (expected, found)
                        page.wait_for_timeout(100)

                page.locator('#autolock-minutes').evaluate(
                    "item => { item.value = '15'; item.dispatchEvent(new Event('change')); }")
                state(vaultId=third, autoLockMinutes=15, unlocked=True)
                lock(page)
                page.locator('#profile-field').click()
                page.locator('#vault-picker').get_by_role('button', name='Work').click()
                unlock(SECOND_MASTER, 'From the worker into Work')
                state(vaultId=work, autoLockMinutes=5, unlocked=True)
                lock(page)
                state(vaultId=work, unlocked=False)

                # Deleting one from the popup takes only that one.
                unlock(SECOND_MASTER, 'From the worker into Work')
                before = documents(f'{uid}/vault/header/records'), documents(f'{uid}/vaults/{third}/records')
                open_delete(page, 'both')
                shot(page, 'extension-delete')
                confirm_master(page, SECOND_MASTER, 'Work')
                expect(page.locator('#shell')).to_have_attribute('data-view', 'locked', timeout=25_000)
                assert [vault_id(row) for row in documents(f'{uid}/vaults')] == [third]
                assert documents(f'{uid}/vaults/{work}/records') == []
                assert (documents(f'{uid}/vault/header/records'), documents(f'{uid}/vaults/{third}/records')) == before
        finally:
            pages.stop()
    (first,) = documents(f'{uid}/vault')
    assert vault_id(first) == family
    # The other device had what the worker saved into that vault, and hears of its deletion.
    expect(device.page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked', timeout=20_000)
    assert len(device.vaults()) == 1
    device.close()
    print('Several cloud vaults in the browser extension passed', flush=True)


def run(browser, url, platform):
    email = f'vaults-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device, other = (Device(browser, url, platform, regular_sync=False) for _ in range(2))
    device.sign_in_first(email)
    other.sign_in_first(email)
    _, work = several(device, other, uid)
    switching(device, other)
    no_second_copy(device, other, uid, work)
    errors(other, uid)
    device.close()
    other.close()
    print(f'Several cloud vaults on {platform} passed', flush=True)
    deletion(browser, url, platform)


if __name__ == '__main__':
    with sync_playwright() as runner, serve('dist-emulator') as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in [*PLATFORMS, 'extension'] if name in sys.argv] or [*PLATFORMS, 'extension']:
            if name == 'extension':
                extension(runner, chromium, address)
            else:
                run(chromium, address, name)
        chromium.close()
