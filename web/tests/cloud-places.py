"""An account with two cloud vaults: one at the place that every released version knows, and a further one. Nothing in the app
makes a further one yet, so the server moves a real vault there, and the app finds it when it is linked again. Each vault syncs
with its own place only. In the web, Android and Windows versions, with the regular check of every five minutes switched off.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/cloud-places.py [web] [android] [windows]
"""
import os
import re
import sys
import time
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import MASTER, PLATFORMS, PROJECT, SECOND_MASTER, Device
from extension_browser import ROOT, call, choose_new, confirm_master, create_user, no_vault_here, serve

RULES = f'http://127.0.0.1:8187/emulator/v1/projects/{PROJECT}:securityRules'
USERS = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/users/'
INVITATION = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/'
COMMIT = re.compile(r'127\.0\.0\.1:8187/.*documents:commit')
TOKEN = re.compile(r'securetoken\.googleapis\.com')
# Runs `change` on every saved vault, and returns them.
SAVED = '''async change => {
    const work = eval(change), kept = localStorage.getItem('fixture.store');
    if (kept) {
        const store = JSON.parse(kept);
        store.data.vaults.forEach(work);
        localStorage.setItem('fixture.store', JSON.stringify(store));
        return store.data.vaults;
    }
    const answer = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const db = await answer(indexedDB.open('password-vault'));
    const vaults = db.transaction('vaults', 'readwrite').objectStore('vaults');
    const all = await answer(vaults.getAll());
    for (const item of all) { work(item); await answer(vaults.put(item)); }
    db.close();
    return all;
}'''


def publish(rules):
    call(RULES, {'rules': {'files': [{'name': 'firestore.rules', 'content': rules}]}}, 'PUT')


def documents(place):
    return call(f'{USERS}{place}?pageSize=300', method='GET', owner=True).get('documents', [])


def first_vault(uid):
    """Everything at the place that every version knows."""
    return documents(f'{uid}/vault'), documents(f'{uid}/vault/header/records')


def delete(place):
    for row in documents(f'{place}/records'):
        call(f"{USERS}{place}/records/{row['name'].rsplit('/', 1)[1]}", method='DELETE', owner=True)
    call(USERS + place, method='DELETE', owner=True)


def move(uid):
    """The server puts the first vault into its further place. Returns its id."""
    (header,), records = first_vault(uid)
    vault = header['fields']['vaultId']['stringValue']
    call(f'{USERS}{uid}/vaults/{vault}', {'fields': header['fields']}, 'PATCH', owner=True)
    for row in records:
        call(f"{USERS}{uid}/vaults/{vault}/records/{row['name'].rsplit('/', 1)[1]}", {'fields': row['fields']}, 'PATCH', owner=True)
    delete(f'{uid}/vault/header')
    return vault


def lock(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked')


def open_vault(device, name, master):
    page = device.page
    if page.locator('#profile-picker').is_visible() and page.locator('#profile-picker').inner_text() != name:
        page.locator('#profile-field').click()
        page.locator('#vault-picker').get_by_role('button', name=name).click()
    device.unlock(master)


def shows(device, title, seconds=20):
    expect(device.page.locator('#records')).to_contain_text(title, timeout=seconds * 1000)


def settings(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()


def uploads_at_the_start(device, other):
    """An account with its only vault, which stays locked: what it wrote without a connection goes up at the next start."""
    page = device.page
    device.context.set_offline(True)
    device.save('Written before the start')
    lock(page)
    page.goto('about:blank')
    device.context.set_offline(False)
    page.goto(device.url)
    shows(other, 'Written before the start')
    expect(page.locator('#master')).to_be_visible()
    device.unlock(MASTER)


def two_places(device, other, uid):
    """Both devices were just linking the vault when it got its further place. Linking it again finds it there."""
    for one in (device, other):
        lock(one.page)
        one.page.evaluate(SAVED, 'item => { item.linking = item.cloud; delete item.cloud; }')
        one.page.goto('about:blank')
    vault = move(uid)
    device.page.goto(device.url)
    expect(device.page.locator('#master')).to_be_visible(timeout=20_000)
    device.page.locator('#accounts-open').click()
    device.page.locator('#new-vault').click()
    choose_new(device.page)
    device.page.locator('#vault-name').fill('Work')
    device.create_vault(SECOND_MASTER)
    device.save('Work item')
    device.sync('Link current vault')
    device.sync()
    work = first_vault(uid)
    assert len(work[1]) == 1 and work[0][0]['fields']['vaultId']['stringValue'] != vault
    lock(device.page)
    open_vault(device, 'Family', MASTER)
    device.sync('Link current vault')
    saved = {item['header']['vaultId']: item for item in device.page.evaluate(SAVED, 'item => item')}
    assert saved.pop(vault).get('further') is True, 'The vault did not find its further place'
    assert not any(item.get('further') for item in saved.values()), 'The first vault has changed its place'
    other.page.goto(other.url)
    other.unlock(MASTER)
    other.sync('Link current vault')
    return vault, work


def works_as_before(device, other):
    """Items both ways at once, a new name and a new master password."""
    device.save('From one')
    shows(other, 'From one')
    other.save('From two')
    shows(device, 'From two')
    page = device.page
    settings(page)
    page.locator('#rename-vault').click()
    page.locator('#rename-vault-dialog [name=name]').fill('Family again')
    page.locator('#rename-vault-dialog .main-button').click()
    page.locator('#security-settings [data-close]').first.click()
    expect(other.page.locator('#current-vault-name')).to_have_text('Family again', timeout=20_000)

    changed, page = 'A changed passphrase for the family', other.page
    settings(page)
    page.locator('#open-password-recovery').click()
    page.locator('#change-master').click()
    form = page.locator('#change-master-dialog')
    form.locator('[name=next]').fill(changed)
    form.locator('[name=confirm]').fill(changed)
    form.get_by_role('button', name='Change master password').click()
    confirm_master(page, MASTER)
    expect(page.locator('#locked')).to_be_visible(timeout=20_000)
    expect(device.page.locator('#locked')).to_be_visible(timeout=20_000)
    for one in (device, other):
        open_vault(one, 'Family again', changed)
        shows(one, 'From two')
    return changed


def closed_vault_uploads(device, other, family):
    """What still waits when a vault is closed goes up once: when another vault opens, and with the connection."""
    page, tries = device.page, []

    def refuse(route):
        tries.append(route)
        route.abort()

    page.route(COMMIT, refuse)
    device.save('Waits while closed')
    end = time.monotonic() + 40
    while len(tries) < 5:  # Firestore repeats it by itself. After that only the app can do it.
        assert time.monotonic() < end, 'The upload was not tried'
        page.wait_for_timeout(50)
    lock(page)
    page.unroute(COMMIT)
    page.wait_for_timeout(8000)  # The locked page has nothing that tries again.
    expect(other.page.locator('#records')).not_to_contain_text('Waits while closed')
    open_vault(device, 'Work', SECOND_MASTER)
    shows(other, 'Waits while closed')
    shows(device, 'Work item')
    expect(page.locator('#records')).not_to_contain_text('Waits while closed')

    lock(page)
    open_vault(device, 'Family again', family)
    device.context.set_offline(True)
    device.save('Written without a connection')
    lock(page)
    device.context.set_offline(False)
    shows(other, 'Written without a connection')
    expect(page.locator('#locked')).to_be_visible()


def way_back(device, other, family):
    """Rules that do not know further vaults refuse this one. That is no refused account and no deleted vault."""
    page, rules, checks = device.page, (ROOT / 'firestore.rules').read_text(), []
    known = 'match /users/{uid}/vaults/{vaultId} {'
    assert rules.count(known) == 1, 'The rule for further vaults has changed'
    publish(rules.replace(known, 'match /users/{uid}/nothing/{vaultId} {'))
    try:
        page.on('request', lambda request: checks.append(request.url) if TOKEN.search(request.url) else None)
        page.reload()
        expect(page.locator('#master')).to_be_visible(timeout=20_000)
        open_vault(device, 'Family again', family)
        shows(device, 'From two')
        device.save('While it is refused')
        page.wait_for_timeout(3000)
        checks.clear()
        page.wait_for_timeout(22_000)  # Asking about the account again after 5 and 15 seconds would not help.
        device.unlocked()
        assert checks == [], f'{len(checks)} more checks of an account that is fine'
        assert len(device.vaults()) == 2
        lock(page)
        open_vault(device, 'Work', SECOND_MASTER)  # The first vault goes on.
        device.save('Work goes on')
        device.sync()
        lock(page)
        open_vault(device, 'Family again', family)
        shows(device, 'While it is refused')
    finally:
        publish(rules)
    device.context.set_offline(True)
    page.wait_for_function('() => !navigator.onLine')
    device.context.set_offline(False)
    shows(other, 'While it is refused', 70)


def access_removed(device, email, family):
    """The server refuses the next change of the further vault, and it closes at once. Nothing is lost when the access is back."""
    def active(value):
        call(f'{INVITATION}{email}?updateMask.fieldPaths=active', {'fields': {'active': {'booleanValue': value}}}, 'PATCH', owner=True)

    active(False)
    device.save('After the removal')
    expect(device.page).to_have_url(device.url + 'auth.html', timeout=10_000)
    active(True)
    device.sign_in_first(email)
    device.page.locator('#vault-choice').get_by_role('button', name='Family again').click(timeout=20_000)  # After a sign-in, two vaults are a choice.
    open_vault(device, 'Family again', family)
    shows(device, 'After the removal')


def account_stays(device, uid):
    """The account cannot go while a further vault is left, also without a first one."""
    page = device.page
    delete(f'{uid}/vault/header')
    settings(page)
    page.locator('#settings-delete').click()
    page.locator('#session-sheet').locator('[value=account]').check()
    page.locator('#session-sheet-submit').click()
    page.locator('#delete-account-form [name=confirm]').check()
    page.locator('#delete-account-form button[type=submit]').click()
    expect(page.locator('#delete-account-form .form-message')).to_contain_text('Delete your cloud vault', timeout=20_000)
    page.locator('#delete-account-dialog [data-close]').click()
    page.locator('#security-settings [data-close]').first.click()


def deleted_for_good(device, uid, vault):
    """Another device deletes the further vault for good. Only that one goes."""
    before = {item['id'] for item in device.vaults()}
    call(f'{USERS}{uid}/deletedVaults/{vault}', {'fields': {'deletedAt': {'timestampValue': '2027-01-01T00:00:00Z'}}}, 'PATCH', owner=True)
    delete(f'{uid}/vaults/{vault}')
    expect(device.page.locator('#shell')).not_to_have_attribute('data-view', 'unlocked', timeout=20_000)
    device.page.wait_for_timeout(1000)
    left = device.page.evaluate(SAVED, 'item => item')
    assert len(before) == 2 and [item['header']['vaultId'] != vault for item in left] == [True], left


def run(browser, url, platform):
    email = f'places-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device = Device(browser, url, platform, regular_sync=False)
    device.sign_in_first(email)
    choose_new(device.page)
    device.page.locator('#vault-name').fill('Family')
    device.create_vault(MASTER)
    device.save('Family item')
    device.sync('Link current vault')
    device.sync()
    other = Device(browser, url, 'web', regular_sync=False)
    other.sign_in_first(email)
    no_vault_here(other.page)
    other.page.locator('#choose-download').click()
    expect(other.page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=25_000)
    other.unlock(MASTER)

    uploads_at_the_start(device, other)
    vault, work = two_places(device, other, uid)
    family = works_as_before(device, other)
    closed_vault_uploads(device, other, family)
    assert first_vault(uid) == work, 'The first vault changed with the further one'
    open_vault(device, 'Family again', family)
    way_back(device, other, family)
    other.close()
    access_removed(device, email, family)
    account_stays(device, uid)
    deleted_for_good(device, uid, vault)
    device.close()
    print(f'Two cloud vaults on {platform}: own places, sync, name, password, closed uploads, older rules, removed access and deletion passed', flush=True)


if __name__ == '__main__':
    with sync_playwright() as runner, serve('dist-emulator') as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            run(chromium, address, name)
        chromium.close()
