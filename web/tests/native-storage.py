"""The vaults of the Android app in its own database: a synced vault that moves there with changes that wait for the server,
and what every platform shows when the saved vaults cannot be read, and while a large change is on its way to the server.

The database is the stand-in of tests/vault-store; VaultStoreTest.kt checks the real one. Run with the Firebase emulators,
after `npm run build:emulator`: python3 web/tests/native-storage.py [sync] [outside] [web] [android] [windows] [progress]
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


# Android saves a new passkey into the database by itself, and then tells the page (PasskeySave.kt). Until the page has given
# the next list of logins to autofill, a copy of the passkey still waits outside, but nobody has to open that one.
OUTSIDE = ''';(() => {
    const { nativeCallback, nativePromise } = window.Capacitor;
    window.Capacitor.PluginHeaders.find(plugin => plugin.name === 'HirzDevice').methods.push({ name: 'autofillAuthorize', rtype: 'promise' });
    window.listeners = {};
    window.Capacitor.nativeCallback = (plugin, method, options, callback) => {
        if (method === 'addListener') listeners[options.eventName] = callback;
        return nativeCallback(plugin, method, options, callback);
    };
    window.Capacitor.nativePromise = async (plugin, method, options) => {
        if (method === 'autofillAuthorize') {
            localStorage.setItem('fixture.asked', Number(localStorage.getItem('fixture.asked')) + 1);
            throw new Error('Nobody touches the phone');
        }
        // As NativeVault.pending: only a copy that is not in the vault needs the owner.
        const copy = localStorage.getItem('fixture.copyWaits');
        if (method === 'autofillPending' && copy && !Object.keys(storeControl.disk.tables.records).some(key => JSON.parse(key)[1] === copy)) {
            throw Object.assign(new Error('Locked'), { code: 'AUTH_REQUIRED' });
        }
        const answer = await nativePromise(plugin, method, options);
        if (method === 'autofillWaiting') return { waiting: !!localStorage.getItem('fixture.copyWaits') };
        if (method === 'autofillSuggestions' && options.records) localStorage.removeItem('fixture.copyWaits');
        return answer;
    };
    window.saveOutside = rows => {
        const disk = storeControl.disk;
        for (const [table, key, row] of rows) disk.tables[table][key] = row;
        disk.revision++;
        storeControl.disk = disk;
        localStorage.setItem('fixture.database', JSON.stringify(disk));
        localStorage.setItem('fixture.copyWaits', rows[0][2][1]);
    };
})();'''


def shows_what_android_saved(browser, url):
    email = f'outside-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    phone = Device(browser, url, 'android')
    phone.context.add_init_script(DATABASE + OUTSIDE)
    page = phone.page
    phone.sign_in_first(email)
    phone.create_vault(MASTER)
    phone.save('Old login')
    phone.sync('Link current vault')
    page.evaluate("localStorage.setItem('fixture.vaultStore', 'move')")
    page.reload()
    phone.unlock(MASTER)

    # Two records of this vault, taken out of the database again before the server hears of them.
    phone.context.route(SERVER, lambda route: route.abort())
    before = json.loads(page.evaluate("localStorage.getItem('fixture.database')"))
    phone.save('While open')
    phone.save('While locked')
    after = json.loads(page.evaluate("localStorage.getItem('fixture.database')"))
    new = [[(table, key, row) for table in ('records', 'outbox') for key, row in after['tables'][table].items()
            if key not in before['tables'][table] and json.loads(key)[1] == record]
           for record in dict.fromkeys(json.loads(key)[1] for key in after['tables']['records'] if key not in before['tables']['records'])]
    assert [len(rows) for rows in new] == [2, 2], new
    # The app and Android must agree on every column of a new record.
    for _, key, row in sum(new, []):
        assert row == (json.loads(key) + [1, row[3], None, None, None])[:7] if len(row) == 7 else row == json.loads(key) + [row[3], None, None], row
    page.evaluate("disk => localStorage.setItem('fixture.database', JSON.stringify(disk))", before)
    phone.context.unroute_all(behavior='ignoreErrors')
    page.reload()
    phone.unlock(MASTER)
    titles = page.locator('#records .record-open')
    expect(titles).to_have_count(1)
    records = cloud(uid)

    # The vault is open behind the browser: the passkey shows once and goes to the server, and nobody touches the app.
    page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, value: true })")
    # Its copy could not be kept, so only the message of Android can tell.
    page.evaluate("rows => { saveOutside(rows); localStorage.removeItem('fixture.copyWaits'); listeners.passkeySaved({}); }", new[0])
    expect(titles.filter(has_text='While open')).to_have_count(1)
    expect(titles).to_have_count(2)
    page.wait_for_function("() => !Object.keys(storeControl.disk.tables.outbox).length", timeout=25000)
    assert cloud(uid) == records + 1, (cloud(uid), records)

    # The app was closed: the Master Password alone opens the vault with the passkey in it.
    page.reload()
    page.evaluate('rows => saveOutside(rows)', new[1])
    phone.unlock(MASTER)
    expect(titles.filter(has_text='While locked')).to_have_count(1)
    expect(titles).to_have_count(3)
    page.wait_for_function("() => !Object.keys(storeControl.disk.tables.outbox).length", timeout=25000)
    assert cloud(uid) == records + 2, (cloud(uid), records)
    page.wait_for_function("() => !localStorage.getItem('fixture.copyWaits')")
    asked = "() => localStorage.getItem('fixture.asked')"
    assert page.evaluate(asked) is None, 'asked for the fingerprint'

    # The way without the vault still asks, so the check above can fail.
    page.reload()
    page.evaluate("localStorage.setItem('fixture.copyWaits', 'f'.repeat(32))")
    phone.unlock(MASTER)
    page.wait_for_function("() => localStorage.getItem('fixture.asked') === '1'")
    phone.close()
    print('Native storage: what Android saved shows at once, only once, and syncs without a further question', flush=True)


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
    checks = {'sync': moves_with_waiting_changes, 'outside': shows_what_android_saved, **{name: lambda *at, name=name: says_what_is_wrong(*at, name) for name in PLATFORMS},
              'progress': lambda *at: [says_how_much_is_left(*at, name) for name in PLATFORMS]}
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in checks if name in sys.argv] or checks:
            checks[name](chromium, address)
        chromium.close()
