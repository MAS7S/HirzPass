"""The vaults of the Android app in its own database: a synced vault that moves there with changes that wait for the server,
and what every platform shows when the saved vaults cannot be read, and while a large change is on its way to the server.

The database is the stand-in of tests/vault-store; VaultStoreTest.kt checks the real one. Run with the Firebase emulators,
after `npm run build:emulator`: python3 web/tests/native-storage.py [sync] [web] [android] [windows] [progress]
"""
import json
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import PLATFORMS, Device, cloud
from android_store import DATABASE
from extension_browser import MASTER, ROOT, confirm_master, create_user, no_vault_here, serve

SERVER = 'http://127.0.0.1:8187/**'
FILE = bytes(at * 31 % 251 for at in range(40000))
NEW_MASTER = 'A new passphrase for both of the devices'
ROWS = '''async () => {
    const db = await new Promise(resolve => { const opening = indexedDB.open('password-vault');
        opening.onsuccess = () => resolve(opening.result); });
    const names = ['vaults', 'records', 'outbox'];
    const all = await Promise.all(names.map(name => new Promise(resolve => {
        const reading = db.transaction(name).objectStore(name).getAll();
        reading.onsuccess = () => resolve(reading.result); })));
    db.close();
    return Object.fromEntries(names.map((name, at) => [name, all[at]]));
}'''
TEXT = {language: json.loads((ROOT / f'web/src/locales/{language}.json').read_text(encoding='utf-8')) for language in ('en', 'ar')}
# Breaks the place where each platform keeps the vaults, while `fixture.storageBroken` is set.
BREAK = {
    'web': '''(() => { const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (name, ...rest) {
            if (name === 'password-vault' && localStorage.getItem('fixture.storageBroken')) throw new DOMException('Fixture', 'UnknownError');
            return open.call(this, name, ...rest);
        }; })();''',
    'android': DATABASE,
    'windows': '''(() => { const { invoke } = globalThis.__TAURI_INTERNALS__;
        globalThis.__TAURI_INTERNALS__.invoke = async (command, args) => {
            if (command === 'read_store' && localStorage.getItem('fixture.storageBroken')) throw 'Fixture';
            return invoke(command, args);
        }; })();''',
}


def database(page):
    """What the app holds: whether the vaults are there, and the number of rows in every table."""
    disk = json.loads(page.evaluate("localStorage.getItem('fixture.database')"))
    return disk['native'], {name: len(rows) for name, rows in disk['tables'].items()}


def edit(device, title, next_title):
    page = device.page
    page.locator('[data-tab=home]:visible').click()
    page.locator('#records article').filter(has_text=title).locator('.more-item').click()
    page.get_by_role('button', name='Edit', exact=True).click()
    page.locator('#editor [name=title]').fill(next_title)
    page.get_by_role('button', name='Save account').click()
    expect(page.locator('#records')).to_contain_text(next_title)


def back_online(device):
    """Firebase waits longer after every failure, so the first try can still say that it is offline."""
    device.context.unroute_all(behavior='ignoreErrors')
    page = device.page
    page.locator('[data-tab=home]:visible').click()
    page.locator('#cloud').click()
    for _ in range(12):
        page.get_by_role('button', name='Sync now', exact=True).click()
        try:
            return expect(page.locator('#sync')).to_be_hidden(timeout=5000)
        except AssertionError:
            continue
    raise AssertionError(page.locator('#sync .form-message').inner_text())


def moves_with_waiting_changes(browser, url):
    email = f'native-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    phone, laptop = Device(browser, url, 'android'), Device(browser, url, 'web')
    phone.context.add_init_script(DATABASE)
    page = phone.page
    phone.sign_in_first(email)
    phone.create_vault(MASTER)
    phone.save('Shared login')
    phone.save('Quiet login')
    phone.sync('Link current vault')
    laptop.sign_in_first(email)
    no_vault_here(laptop.page)
    laptop.page.locator('#choose-download').click()
    expect(laptop.page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=25000)
    laptop.unlock(MASTER)

    # Without the server, both devices change the same login, and the phone gets a new one with a file.
    for device in (phone, laptop):
        device.context.route(SERVER, lambda route: route.abort())
    edit(phone, 'Shared login', 'Changed on the phone')
    edit(laptop, 'Shared login', 'Changed on the laptop')
    page.locator('#add:visible').click()
    page.locator('.sheet-action[data-create-item=password]').click()
    page.locator('#editor [name=title]').fill('Waiting login')
    with page.expect_file_chooser() as chooser:
        page.locator('#editor-attach-file').click()
    chooser.value.set_files({'name': 'waiting.bin', 'mimeType': 'application/octet-stream', 'buffer': FILE})
    page.get_by_role('button', name='Save account').click()
    expect(page.locator('#records')).to_contain_text('Waiting login', timeout=20000)
    back_online(laptop)

    # The update of the app moves everything, also what still waits.
    before = page.evaluate(ROWS)
    assert database(page)[0] is False and len(before['outbox']) >= 3, (database(page), len(before['outbox']))
    page.evaluate("localStorage.setItem('fixture.vaultStore', 'move')")
    page.reload()
    expect(page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=30000)
    assert database(page) == (True, {name: len(rows) for name, rows in before.items()}), database(page)
    phone.unlock(MASTER)
    seen = phone.titles()
    assert all(title in seen for title in ('Changed on the phone', 'Quiet login', 'Waiting login')), seen

    # The server answers again: the conflict shows, the choice counts on both devices, and nothing waits any more.
    back_online(phone)
    conflict = page.locator('#records .record-open').filter(has_text='Sync conflict')
    expect(conflict).to_have_count(1, timeout=20000)
    # Opened again without the server, so the conflict can only come from the database.
    phone.context.route(SERVER, lambda route: route.abort())
    page.reload()
    expect(page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=30000)
    phone.unlock(MASTER)
    expect(conflict).to_have_count(1)
    conflict.click()
    expect(page.locator('#comparison')).to_contain_text('Changed on the phone')
    expect(page.locator('#comparison')).to_contain_text('Changed on the laptop')
    page.get_by_role('button', name='Keep local version').click()
    expect(page.locator('#compare')).to_be_hidden()
    back_online(phone)
    native, rows = database(page)
    assert native and rows['outbox'] == 0 and rows['records'] == cloud(uid), (rows, cloud(uid))
    laptop.sync()
    seen = laptop.titles()
    assert all(title in seen for title in ('Changed on the phone', 'Quiet login', 'Waiting login')), seen
    assert 'Changed on the laptop' not in seen and 'Sync conflict' not in seen, seen
    laptop.page.locator('#records .record-open').filter(has_text='Waiting login').click()
    with laptop.page.expect_download() as download:
        laptop.page.get_by_role('button', name='waiting.bin').click()
    assert download.value.path().read_bytes() == FILE

    # And the other way: a change of the laptop, then a new master password, which the old copy must not outlive.
    laptop.page.reload()
    laptop.unlock(MASTER)
    laptop.save('Later login')
    laptop.sync()
    phone.sync()
    assert 'Later login' in phone.titles()
    assert database(page)[1]['records'] == cloud(uid)
    assert len(page.evaluate(ROWS)['vaults']) == 1  # The old copy is still there for a way back.
    other = laptop.page
    other.locator('[data-tab=profile]:visible').click()
    other.locator('#profile-settings').click()
    other.locator('#open-password-recovery').click()
    other.locator('#change-master').click()
    for name in ('next', 'confirm'):
        other.locator(f'#change-master-dialog [name={name}]').fill(NEW_MASTER)
    other.locator('#change-master-dialog').get_by_role('button', name='Change master password').click()
    confirm_master(other, MASTER)
    expect(other.locator('#locked')).to_be_visible(timeout=20000)
    expect(page.locator('#unlocked')).to_be_hidden(timeout=45000)
    page.reload()
    expect(page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=30000)
    phone.unlock(NEW_MASTER)
    assert 'Waiting login' in phone.titles() and database(page)[0]
    assert page.evaluate(ROWS) == {'vaults': [], 'records': [], 'outbox': []}
    phone.close()
    laptop.close()
    print('Native storage: waiting changes, a conflict, a file and a new master password sync after the move', flush=True)


def says_what_is_wrong(browser, url, platform):
    email = f'broken-{uuid.uuid4().hex[:8]}@example.test'
    create_user(email)
    device = Device(browser, url, platform)
    device.context.add_init_script(BREAK[platform])
    page = device.page
    device.sign_in_first(email)
    device.create_vault(MASTER)
    device.save('Kept login')
    problem = page.locator('#storage-problem')
    expect(problem).to_be_hidden()
    page.evaluate("localStorage.setItem('fixture.storageBroken', '1')")
    for language in ('en', 'ar'):
        page.reload()
        expect(problem).to_be_visible(timeout=20000)
        if language == 'ar':
            page.evaluate("""() => { const picker = document.querySelector('#settings-language');
                picker.value = 'ar'; picker.dispatchEvent(new Event('change', { bubbles: true })); }""")
        text = TEXT[language]
        expect(page.locator('#lock-title')).to_have_text(text['storage.title'])
        assert problem.locator('p').all_inner_texts() == [text['storage.kept'], text['storage.careful']]
        if os.getenv('HIRZ_SHOTS'):
            page.screenshot(path=f"{os.environ['HIRZ_SHOTS']}/{platform}-{language}.png")
    page.wait_for_timeout(5000)  # Longer than a notice. It stays, and there is no way to make a new vault over it.
    expect(problem).to_be_visible()
    for hidden in ('#unlock-form', '#unlock-submit', '#vault-choice', '#new-vault', '#import', '#lock-account', '#notice'):
        expect(page.locator(hidden)).to_be_hidden()
    page.locator('#storage-retry').click()  # Still broken.
    expect(problem).to_be_visible(timeout=20000)
    page.evaluate("localStorage.removeItem('fixture.storageBroken')")
    page.locator('#storage-retry').click()
    expect(page.locator('#unlock-form')).to_be_visible(timeout=30000)
    expect(problem).to_be_hidden()
    device.unlock(MASTER)
    assert 'Kept login' in device.titles()
    device.close()
    print(f'Broken storage on {platform}: a page that stays, and the vault opens after Try again', flush=True)


def says_how_much_is_left(browser, url, platform):
    email = f'progress-{uuid.uuid4().hex[:8]}@example.test'
    create_user(email)
    device = Device(browser, url, platform)
    page = device.page
    device.sign_in_first(email)
    device.create_vault(MASTER)
    device.save('First login')
    device.sync('Link current vault')
    progress = page.locator('#sync-progress')

    # The server gets the first write only when the test lets it through, so the number cannot run away.
    held, holding = [], [True]
    device.context.route('**/documents:commit*', lambda route: held.append(route) if holding[0] else route.continue_())
    page.locator('[data-tab=home]:visible').click()
    page.locator('#add:visible').click()
    page.locator('.sheet-action[data-create-item=password]').click()
    page.locator('#editor [name=title]').fill('Large login')
    with page.expect_file_chooser() as chooser:
        page.locator('#editor-attach-file').click()
    chooser.value.set_files({'name': 'large.bin', 'mimeType': 'application/octet-stream', 'buffer': FILE})
    page.get_by_role('button', name='Save account').click()
    expect(page.locator('#records')).to_contain_text('Large login', timeout=20000)
    for language in ('ar', 'en'):
        page.evaluate("""language => { const picker = document.querySelector('#settings-language');
            picker.value = language; picker.dispatchEvent(new Event('change', { bubbles: true })); }""", language)
        text = TEXT[language]
        page.locator('#cloud').click()
        page.get_by_role('button', name=text['sync.now'], exact=True).click()
        expect(page.locator('#sync-running')).to_have_text(text['sync.running'])
        # The login, the three parts of its file, and the login again, now with the file.
        expect(page.locator('#sync-left')).to_have_text(text['sync.left'].replace('{count}', '5'))
        if language == 'ar':
            page.locator('#sync [data-close]').click()
            expect(page.locator('#sync')).to_be_hidden()
    holding[0] = False
    for route in held:
        route.continue_()
    expect(page.locator('#sync')).to_be_hidden(timeout=20000)
    page.locator('#cloud').click()
    expect(page.locator('#sync')).to_be_visible()
    expect(progress).to_be_hidden()
    device.close()
    print(f'Sync on {platform}: the page says that it runs and how much is left, in both languages', flush=True)


if __name__ == '__main__':
    checks = {'sync': moves_with_waiting_changes, **{name: lambda *at, name=name: says_what_is_wrong(*at, name) for name in PLATFORMS},
              'progress': lambda *at: [says_how_much_is_left(*at, name) for name in PLATFORMS]}
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in checks if name in sys.argv] or checks:
            checks[name](chromium, address)
        chromium.close()
