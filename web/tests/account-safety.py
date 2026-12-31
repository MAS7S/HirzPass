"""What must hold for several accounts on one device when something goes wrong: old vaults without an owner, slow or
broken storage, a list that cannot be saved, two tabs at once, an account that is deleted while the app stops, and
autofill or a fingerprint key that fails.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/account-safety.py [web] [android] [windows] [the name of a check] ...
"""
import base64
import json
import os
import re
import sys
import time
import traceback
import uuid
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

from accounts import SECOND_MASTER, Device
from extension_browser import MASTER, PASSWORD, PROJECT, call, cancel_google, choose_new, create_user, no_vault_here, open_google, serve

# `fixture.slow` delays the storage of the sign-in sessions by that many milliseconds, or breaks it.
# `fixture.fail` makes saving the list of accounts fail. The page also notes what autofill
# holds each time another account becomes the current one.
FAULTS = '''(() => {
    const open = IDBFactory.prototype.open;
    const events = ['success', 'error', 'upgradeneeded', 'blocked'];
    const started = performance.now();
    IDBFactory.prototype.open = function (name, ...rest) {
        const slow = localStorage.getItem('fixture.slow');
        if (name !== 'firebaseLocalStorageDb' || !slow) return open.call(this, name, ...rest);
        const answer = new EventTarget();
        for (const type of events) answer.addEventListener(type, event => answer['on' + type]?.(event));
        if (slow === 'broken') {
            answer.error = new DOMException('Broken', 'UnknownError');
            setTimeout(() => answer.dispatchEvent(new Event('error')));
            return answer;
        }
        setTimeout(() => {
            const request = open.call(this, name, ...rest);
            for (const type of events) request.addEventListener(type, () => {
                if (type !== 'error') answer.result = request.result;
                answer.error = type === 'error' ? request.error : null;
                answer.transaction = request.transaction;
                answer.dispatchEvent(new Event(type));
            });
        }, Math.max(0, Number(slow) - (performance.now() - started) % Number(slow)));
        return answer;
    };
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
        if (key === 'hirz.accounts') {
            if (this.getItem('fixture.fail') === 'list') throw new DOMException('Full', 'QuotaExceededError');
            const autofill = JSON.parse(this.getItem('fixture.autofill') || '{}').profile ?? null;
            set.call(this, 'fixture.activated', JSON.stringify([
                ...JSON.parse(this.getItem('fixture.activated') || '[]'), [JSON.parse(value).active, autofill]]));
        }
        return set.call(this, key, value);
    };
})();'''

# Changes the saved vaults the way an older version left them.
CHANGE_VAULTS = '''async ([id, change]) => {
    const kept = localStorage.getItem('fixture.store');
    if (kept) {
        const store = JSON.parse(kept);
        store.data.vaults = store.data.vaults.map(item => item.id === id ? JSON.parse(JSON.stringify(
            Object.assign(item, { owner: undefined, cloud: undefined, linking: undefined }, change))) : item);
        return localStorage.setItem('fixture.store', JSON.stringify(store));
    }
    const db = await new Promise(resolve => { const opening = indexedDB.open('password-vault');
        opening.onsuccess = () => resolve(opening.result); });
    await new Promise(resolve => { const change_ = db.transaction('vaults', 'readwrite'); const store = change_.objectStore('vaults');
        store.get(id).onsuccess = event => store.put(Object.assign(event.target.result,
            { owner: undefined, cloud: undefined, linking: undefined }, change));
        change_.oncomplete = resolve; });
    db.close();
}'''


class Case(Device):
    """A device with two accounts of its own. The first one signs in at the start."""

    def __init__(self, browser, url, platform, signed_in=True):
        name = uuid.uuid4().hex[:8]
        self.first, self.second = (f'{who}-{name}@example.test' for who in ('ahmed', 'sami'))
        self.ids = {email: create_user(email) for email in (self.first, self.second)}
        super().__init__(browser, url, platform)
        self.context.add_init_script(FAULTS)
        if signed_in:
            self.sign_in_first(self.first)
            self.saved_before()

    def saved_before(self):
        """The accounts as versions up to v0.2.103 saved them: also without a vault."""
        self.page.evaluate('''() => { const list = JSON.parse(localStorage.getItem('hirz.accounts'));
            for (const item of list.accounts) delete item.fresh;
            localStorage.setItem('hirz.accounts', JSON.stringify(list)); }''')

    def identity(self, email):
        return f'{PROJECT}:{self.ids[email]}'

    def set(self, name, value):
        self.page.evaluate('''([name, value]) => value === null ? localStorage.removeItem('fixture.' + name)
            : localStorage.setItem('fixture.' + name, value)''', [name, value])

    def add_on_sign_in_page(self, email):
        """The shortest way to a second account: the sign-in page, without opening a vault."""
        self.page.goto(self.url + 'auth.html')
        self.password(email)
        expect(self.page).to_have_url(self.url, timeout=30000)
        self.saved_before()
        self.ready()

    def ready(self):
        """The current account is signed in and its lock screen is there."""
        expect(self.page.locator('#unlock-form, #vault-choice').filter(visible=True)).to_be_visible(timeout=30000)

    def chooses(self):
        """The list to choose from, because the current account is logged out or gone."""
        expect(self.page.locator('#accounts-title')).to_be_visible(timeout=20000)
        expect(self.page.locator('#accounts-title')).to_have_text('Switch account')

    def lock(self):
        self.page.locator('[data-tab=profile]:visible').click()
        self.page.locator('#profile-lock').click()
        expect(self.page.locator('#locked')).to_be_visible()

    def manage(self):
        """Manage accounts, from the lock screen, the Profile page or the list."""
        page = self.page
        if page.locator('#accounts-open').is_visible():
            page.locator('#accounts-open').click()
        elif not page.locator('#accounts').is_visible():
            self.switch_page()
        if page.locator('#accounts-manage').is_visible():
            page.locator('#accounts-manage').click()

    def ask_to_remove(self, email):
        self.manage()
        self.sheet(email)
        self.page.locator('#account-remove').click()
        expect(self.page.locator('#remove-account-dialog')).to_be_visible(timeout=20000)

    def remove(self, email):
        self.ask_to_remove(email)
        self.page.locator('#remove-account-dialog .danger').click()
        self.removed(email)

    def removed(self, email):
        # Locking the current vault closes the dialog at once, so the list tells when Remove is done.
        self.page.wait_for_function('''email => !JSON.parse(localStorage.getItem('hirz.accounts')).accounts
            .some(item => item.email === email)''', arg=email, timeout=40000)
        expect(self.page.locator('#remove-account-dialog')).to_be_hidden()

    def log_out(self, email):
        self.manage()
        self.sheet(email)
        self.page.locator('#account-log-out').click()

    def emails(self):
        return [item['email'] for item in self.saved()['accounts']]

    def reads(self, email):
        """Which account the page shows as the current one after a start."""
        return self.page.evaluate('''() => { const { active, accounts } = JSON.parse(localStorage.getItem('hirz.accounts'));
            return accounts.find(item => item.uid === active)?.email; }''') == email


def choose_old(page):
    """Right after a sign-in, a vault without an owner is one of the vaults to choose from. It never opens by itself."""
    page.locator('#vault-choice-here').get_by_role('button', name='Old vault, owner unknown').click(timeout=20000)
    expect(page.locator('#profile-picker')).to_contain_text('Old vault, owner unknown')


def old_vaults(device):
    """1. A vault without an owner belongs to nobody until its master password opens it, and Remove never deletes it."""
    page = device.page
    device.create_vault(MASTER)
    device.settings('dark', '15', MASTER)
    device.save('From the old vault')
    vault = device.vaults()[0]['id']
    # An unfinished link to the cloud names the owner as well.
    page.evaluate(CHANGE_VAULTS, [vault, {'linking': device.identity(device.second)}])
    page.goto(device.url)
    no_vault_here(page)
    expect(page.locator('#profile-field')).to_be_hidden()

    page.evaluate(CHANGE_VAULTS, [vault, {}])
    for add in (None, device.second):
        if add is None:
            page.goto(device.url)
        else:
            device.add_on_sign_in_page(add)
            choose_old(page)
        expect(page.locator('#profile-picker')).to_contain_text('Old vault, owner unknown', timeout=20000)
        expect(page.locator('#passkey-unlock')).to_be_hidden()  # A fingerprint does not tell whose vault it is.
    device.remove(device.first)
    assert [item['id'] for item in device.vaults()] == [vault], 'Remove deleted a vault of an unknown owner'
    assert not device.vaults()[0].get('owner')

    # A wrong password changes nothing. The right one makes it a vault of this account, with its fingerprint.
    page.reload()
    device.ready()
    page.locator('#master').fill('Not the right password')
    page.locator('#unlock-submit').click()
    expect(page.locator('#notice')).to_be_visible(timeout=20000)
    assert not device.vaults()[0].get('owner')
    device.unlock(MASTER)
    assert 'From the old vault' in device.titles()
    assert device.vaults() == [{'id': vault, 'owner': device.identity(device.second)}], device.vaults()
    device.lock()
    expect(page.locator('#passkey-unlock')).to_be_visible()
    expect(page.locator('#profile-picker')).not_to_contain_text('owner unknown')

    # Deleting an old vault is a separate choice that names it.
    page.evaluate(CHANGE_VAULTS, [vault, {'name': 'Family'}])
    page.reload()
    expect(page.locator('#profile-picker')).to_have_text('Old vault, owner unknown · Family', timeout=20000)
    page.locator('#accounts-open').click()
    page.locator('#lock-options').get_by_role('button', name='Delete old vault').click()
    dialog = page.locator('#forget-vault-dialog')
    expect(dialog).to_contain_text('Family')
    expect(dialog).to_contain_text('may belong to another person')
    dialog.get_by_role('button', name='Cancel').click()
    assert len(device.vaults()) == 1
    page.locator('#accounts-open').click()
    page.locator('#lock-options').get_by_role('button', name='Delete old vault').click()
    dialog.get_by_role('button', name='Delete old vault').click()
    expect(dialog).to_be_hidden()
    assert device.vaults() == []

    if device.platform == 'windows':
        # The vault of the first Windows version has no owner either. It never keeps an account from its own vault.
        device.set('legacy', '1')
        page.reload()
        expect(page.locator('#lock-title')).to_have_text('Open your existing Windows vault', timeout=20000)
        page.locator('#new-vault').click()
        expect(page.locator('#master-confirm')).to_be_visible()
        expect(page.locator('#profile-field')).to_be_hidden()
        page.locator('#create-back').click()
        expect(page.locator('#lock-title')).to_have_text('Open your existing Windows vault')


def vault_picker(device):
    """With several vaults a field above the password names the chosen one and lists only the vaults of this account."""
    page = device.page
    field, picker, sheet = page.locator('#profile-field'), page.locator('#profile-picker'), page.locator('#vault-picker')
    title = page.locator('#lock-title')
    rows = sheet.get_by_role('button')

    def chosen(screen, name):
        expect(title).to_have_text(screen)
        expect(picker).to_have_text(name)
        expect(sheet).to_be_hidden()
        field.click()
        expect(sheet.locator('[aria-current]')).to_have_text(name)
        back()
        expect(sheet).to_be_hidden()
        expect(title).to_have_text(screen)

    def back():
        page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")

    def pick(name):
        field.click()
        rows.filter(has_text=name).click()

    def create(name, master):
        choose_new(page)
        page.locator('#vault-name').fill(name)
        device.create_vault(master)
        device.lock()

    no_vault_here(page)
    expect(field).to_be_hidden()
    create('Personal', MASTER)
    expect(title).to_have_text('Unlock your vault')
    expect(field).to_be_hidden()  # One vault.
    page.locator('#accounts-open').click()
    page.locator('#new-vault').click()
    expect(title).to_have_text('Create your vault')
    expect(field).to_be_hidden()
    create('Work', SECOND_MASTER)
    kept = device.vaults()
    assert len(kept) == 2, kept

    # The field is above the password and looks like it.
    chosen('Unlock your vault', 'Work')
    look = """item => { const { width, height } = item.getBoundingClientRect(), css = getComputedStyle(item);
        return [width, height, css.backgroundColor, css.borderTopColor, css.borderTopWidth, css.borderRadius, css.color]; }"""
    for color in ('light', 'dark'):
        page.evaluate('color => { document.documentElement.dataset.theme = color; document.activeElement.blur(); }', color)
        page.wait_for_function('document.getAnimations().every(item => item.playState === "finished")')
        assert field.evaluate(look) == page.locator('#master').evaluate(look), color
    assert field.bounding_box()['y'] < page.locator('#master').bounding_box()['y']

    field.click()
    assert sorted(rows.all_inner_texts()) == ['New vault', 'Personal', 'Work'] and rows.last.inner_text() == 'New vault'
    rows.filter(has_text='Work').click()  # The one that is already chosen.
    chosen('Unlock your vault', 'Work')
    page.locator('#master').fill('left behind')
    pick('Personal')
    chosen('Unlock your vault', 'Personal')
    expect(page.locator('#master')).to_have_value('')

    # New vault, and back to the vault that was chosen before, or to another one.
    pick('New vault')
    chosen('Create your vault', 'New vault')
    assert field.bounding_box()['y'] < page.locator('#vault-name').bounding_box()['y']
    back()
    chosen('Unlock your vault', 'Personal')
    pick('New vault')
    page.locator('#create-back').click()
    chosen('Unlock your vault', 'Personal')
    pick('New vault')
    pick('Work')
    chosen('Unlock your vault', 'Work')
    expect(page.locator('#create-back')).to_be_hidden()
    pick('Personal')
    device.unlock(MASTER)
    device.lock()
    pick('Work')
    device.unlock(SECOND_MASTER)
    assert device.vaults() == kept

    # Another account sees none of them.
    device.add_on_sign_in_page(device.second)
    no_vault_here(page)
    expect(field).to_be_hidden()
    expect(page.locator('#profile-options')).not_to_contain_text('Personal')
    expect(page.locator('#profile-options')).not_to_contain_text('Work')
    assert device.vaults() == kept


def sessions_really_end(device):
    """2. An account counts as logged out or removed only when its saved session is gone, however slow the storage is."""
    page = device.page
    device.add_on_sign_in_page(device.second)
    device.log_out(device.second)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    page.locator('#sign-in-back').click()
    device.chooses()

    # Storage that gives no answer: nothing is claimed, and the account stays.
    device.set('slow', 'broken')
    page.reload()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    device.log_out(device.first)
    expect(page.locator('#notice')).to_contain_text('could not confirm', timeout=20000)
    assert device.rows() == [[device.first, '', False], [device.second, 'Logged out', False]], device.rows()
    device.ask_to_remove(device.first)
    page.locator('#remove-account-dialog .danger').click()
    expect(page.locator('#remove-account-dialog .form-message')).to_contain_text('The account was not removed', timeout=20000)
    assert device.emails() == [device.first, device.second]
    page.locator('#remove-account-dialog').get_by_role('button', name='Cancel').click()

    # Slow storage: it waits for the answer.
    device.set('slow', '7000')
    page.reload()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    if device.platform == 'web':  # The same code on every platform. The wait is long, so one of them is enough.
        device.log_out(device.first)
        expect(page).to_have_url(device.url + 'auth.html', timeout=40000)
        assert device_sessions(device) == {}, 'Logged out, but the session is still saved'
        page.goto(device.url)
        device.chooses()
    device.remove(device.first)
    assert device_sessions(device) == {}, 'Removed, but the session is still saved'
    device.remove(device.second)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    device.set('slow', None)
    page.goto(device.url)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    page.wait_for_timeout(1000)
    expect(page.locator('#sign-in-back')).to_be_hidden()
    assert device.saved()['accounts'] == [], device.saved()


def device_sessions(device):
    """The saved sessions, read at once even when the storage of the app is slow."""
    slow = device.page.evaluate("localStorage.getItem('fixture.slow')")
    device.set('slow', None)
    sessions = device.sessions()
    device.set('slow', slow)
    return sessions


def current_log_out_waits(device):
    """2. The Log out button on the Profile page follows the same rule, and locks the vault at once."""
    page = device.page
    device.create_vault(MASTER)
    page.locator('[data-tab=profile]:visible').click()
    device.set('slow', 'broken')
    page.locator('#profile-logout').click()
    expect(page.locator('#notice')).to_contain_text('could not confirm', timeout=20000)
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    assert [item.get('out') for item in device.saved()['accounts']] == [None]
    device.set('slow', None)
    device.add_on_sign_in_page(device.first)
    device.unlock(MASTER)
    page.locator('[data-tab=profile]:visible').click()
    device.set('slow', '7000')
    page.locator('#profile-logout').click()
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    expect(page).to_have_url(device.url + 'auth.html', timeout=40000)
    assert device_sessions(device) == {}, 'Logged out, but the session is still saved'
    assert [item.get('out') for item in device.saved()['accounts']] == [True]


def waiting_logins_stay(device):
    """3. Logging out never deletes a login that Android saved while a vault was locked."""
    page = device.page
    device.create_vault(MASTER)
    first = device.vaults()[0]['id']
    device.add_on_sign_in_page(device.second)
    device.create_vault(SECOND_MASTER)
    second = next(item['id'] for item in device.vaults() if item['id'] != first)
    page.wait_for_function("id => JSON.parse(localStorage.getItem('fixture.autofill') || '{}').profile === id", arg=second)
    device.set('autofill', json.dumps({'profile': second, 'waiting': [first, second]}))
    held = lambda: json.loads(page.evaluate("localStorage.getItem('fixture.autofill')"))
    device.log_out(device.first)
    expect(device.row(device.first)).to_contain_text('Logged out', timeout=20000)
    page.wait_for_timeout(300)
    assert held() == {'profile': second, 'waiting': [first, second]}, held()
    device.log_out(device.second)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    expect(page.locator('#sign-in-back')).to_be_hidden()
    page.goto(device.url)
    device.chooses()
    page.wait_for_timeout(300)
    assert held() == {'profile': None, 'waiting': [first, second]}, held()
    # Remove warns about them first, and deletes only those of its account.
    device.ask_to_remove(device.first)
    expect(page.locator('#remove-account-warning')).to_be_visible()
    page.locator('#remove-account-dialog .danger').click()
    device.removed(device.first)
    assert held() == {'profile': None, 'waiting': [second]}, held()


def autofill_never_mixes(device):
    """4. Autofill lets go of one account before another one becomes the current one."""
    page = device.page
    device.create_vault(MASTER)
    first = device.vaults()[0]['id']
    device.add_on_sign_in_page(device.second)
    device.create_vault(SECOND_MASTER)
    second = next(item['id'] for item in device.vaults() if item['id'] != first)
    held = lambda: json.loads(page.evaluate("localStorage.getItem('fixture.autofill')"))['profile']
    page.wait_for_function("id => JSON.parse(localStorage.getItem('fixture.autofill')).profile === id", arg=second)

    # Android cannot let go: the account stays the current one, and the page says so.
    device.switch_page()
    device.set('fail', 'autofillSuggestions')
    page.evaluate('window.sameDocument = true')
    device.row(device.first).locator('button').click()
    expect(page.locator('#notice')).to_contain_text('was not switched', timeout=20000)
    assert device.reads(device.second) and page.evaluate('window.sameDocument')
    device.set('fail', None)
    page.reload()
    device.unlock(SECOND_MASTER)
    page.wait_for_function("id => JSON.parse(localStorage.getItem('fixture.autofill')).profile === id", arg=second)

    # Switching, and signing in to an account: nothing is left at the moment of the change.
    device.set('activated', None)
    device.switch_page()
    device.new_page_after(lambda: device.row(device.first).locator('button').click())
    device.ready()
    device.unlock(MASTER)
    page.wait_for_function("id => JSON.parse(localStorage.getItem('fixture.autofill')).profile === id", arg=first)
    device.switch_page()
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(device.second)
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(device.second))
    changes = json.loads(page.evaluate("localStorage.getItem('fixture.activated')"))
    assert [uid for uid, _ in changes] == [device.ids[device.first], device.ids[device.second]], changes
    assert all(profile is None for _, profile in changes), changes

    # The app stopped in the middle of a switch: the next start lets go. Its own vault stays.
    device.ready()
    for profile, expected in ((first, None), (second, second)):
        device.set('autofill', json.dumps({'profile': profile, 'waiting': [first]}))
        page.reload()
        device.ready()
        assert held() == expected, (profile, held())


def sessions_match_the_list(device):
    """5. No session stays for an account that is not in the list, and an update signs nobody out."""
    page = device.page
    before = device.sessions()
    page.goto(device.url + 'auth.html')
    device.set('fail', 'list')
    device.password(device.second)
    expect(page.locator('#auth-error')).not_to_have_text('', timeout=20000)
    assert device.sessions() == before, device.sessions()
    expect(page.locator('#auth-error')).to_contain_text('was not added')
    device.set('fail', None)
    device.password(device.second)
    expect(page).to_have_url(device.url, timeout=20000)
    device.ready()
    assert set(device.sessions()) == {device.first, device.second}

    # The app stopped between saving the session and the list.
    page.evaluate('''uid => { const list = JSON.parse(localStorage.getItem('hirz.accounts'));
        localStorage.setItem('hirz.accounts', JSON.stringify({ active: uid, accounts: list.accounts.filter(item => item.uid === uid) })); }''',
                  device.ids[device.first])
    page.reload()
    device.ready()
    page.wait_for_function(SESSION_COUNT, arg=1, timeout=20000)
    assert set(device.sessions()) == {device.first}

    # After an update there is a session and no list yet.
    page.evaluate("localStorage.removeItem('hirz.accounts')")
    page.reload()
    device.ready()
    page.wait_for_timeout(1500)
    assert set(device.sessions()) == {device.first} and device.emails() == [device.first]
    # The first account was removed from the list, but its session is still there.
    page.evaluate('''localStorage.setItem('hirz.accounts', '{"active":"","accounts":[]}')''')
    page.reload()
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert device.sessions() == {} and device.emails() == []


SESSION_COUNT = '''async count => (await new Promise(resolve => { const opening = indexedDB.open('firebaseLocalStorageDb');
    opening.onsuccess = () => { const reading = opening.result.transaction('firebaseLocalStorage')
        .objectStore('firebaseLocalStorage').getAllKeys();
        reading.onsuccess = () => { opening.result.close(); resolve(reading.result.length); }; }; })) === count'''


def photo_waits_for_the_owner(device):
    """1. The lock screen names an old vault without an owner, but shows its photo only to its owner."""
    page = device.page
    photo = page.locator('#lock-avatar img')
    device.create_vault(MASTER)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-edit-photo').click()
    with page.expect_file_chooser() as chooser:
        page.locator('#profile-gallery').click()
    chooser.value.set_files({'name': 'photo.png', 'mimeType': 'image/png', 'buffer': page.locator('#profile-panel').screenshot()})
    expect(page.locator('#profile-edit-photo img')).to_be_visible(timeout=20000)
    vault = device.vaults()[0]['id']
    page.goto(device.url)
    expect(photo).to_be_visible(timeout=20000)

    page.evaluate(CHANGE_VAULTS, [vault, {}])
    for add in (None, device.second):
        if add is None:
            page.goto(device.url)
        else:
            device.add_on_sign_in_page(add)
            choose_old(page)
        expect(page.locator('#profile-picker')).to_contain_text('Old vault, owner unknown', timeout=20000)
        page.wait_for_timeout(500)  # The photo is read after the rest.
        expect(photo).to_have_count(0)
    device.unlock(MASTER)
    page.goto(device.url)
    expect(photo).to_be_visible(timeout=20000)


# A wide picture of 2400 x 1500 with rings around its middle.
LARGE_PICTURE = '''() => { const canvas = Object.assign(document.createElement('canvas'), { width: 2400, height: 1500 });
    const pen = canvas.getContext('2d');
    pen.fillStyle = '#1d4ed8'; pen.fillRect(0, 0, 2400, 1500);
    [['#ffffff', 700], ['#f59e0b', 520], ['#111111', 300], ['#ffffff', 110]].forEach(([color, radius]) => {
        pen.fillStyle = color; pen.beginPath(); pen.arc(1200, 750, radius, 0, 7); pen.fill(); });
    return canvas.toDataURL('image/png').split(',')[1]; }'''


def fits_its_circle(page, circle, pixels=512):
    """The whole picture is inside the circle, in its middle, and not stretched."""
    image = page.locator(f'{circle} img').first
    expect(image).to_be_visible(timeout=20000)
    seen = image.evaluate('''async (image, circle) => { await image.decode(); const box = item => item.getBoundingClientRect();
        const outer = image.closest(circle), ring = getComputedStyle(outer), a = box(outer), b = box(image);
        return { size: [image.naturalWidth, image.naturalHeight], fit: getComputedStyle(image).objectFit,
            circle: a.width - 2 * parseFloat(ring.borderLeftWidth), image: [b.width, b.height],
            offset: [b.x + b.width / 2 - a.x - a.width / 2, b.y + b.height / 2 - a.y - a.height / 2] }; }''', circle)
    assert seen['size'] == [pixels, pixels] and seen['fit'] == 'cover', (circle, seen)
    assert all(abs(side - seen['circle']) < 1 for side in seen['image']), (circle, seen)
    assert all(abs(side) < 1 for side in seen['offset']), (circle, seen)


def large_picture_fits(device):
    """A large picture of the account fits the circle on every screen that shows it."""
    page = device.page
    device.create_vault(MASTER)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-edit-photo').click()
    with page.expect_file_chooser() as chooser:
        page.locator('#profile-gallery').click()
    chooser.value.set_files({'name': 'large.png', 'mimeType': 'image/png', 'buffer': base64.b64decode(page.evaluate(LARGE_PICTURE))})
    fits_its_circle(page, '#profile-edit-photo')
    page.wait_for_function("document.querySelector('#profile-tab-photo img').naturalWidth === 120")
    fits_its_circle(page, '#profile-tab-photo', 120)  # A sharp version of its own, 4 times the 30 pixels it is shown.
    expect(page.locator('#header-avatar img')).to_be_hidden()  # Nothing shows this one.
    page.locator('#switch-account').click()
    fits_its_circle(page, '.account-face')
    page.goto(device.url)
    expect(page.locator('#lock-avatar img')).to_be_visible(timeout=20000)
    folder = os.getenv('HIRZ_UI_SCREENSHOTS')
    for color in ('light', 'dark'):
        page.evaluate('color => { document.documentElement.dataset.theme = color; }', color)
        if folder:
            page.wait_for_timeout(400)  # The colors change slowly.
            page.screenshot(path=f'{folder}/{device.platform}-{color}-lock-photo.png')
    fits_its_circle(page, '#lock-avatar')


def open_delete_account(device, delete_vault=False):
    page = device.page
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#settings-delete').click()
    page.locator('#session-sheet').locator('[value=account]').check()
    page.locator('#session-sheet-submit').click()
    form = page.locator('#delete-account-form')
    expect(form.locator('#delete-account-vaults li')).to_have_count(1)
    form.locator('[name=confirm]').check()
    if delete_vault:
        form.locator('[name=local]').check()
    return form.locator('button[type=submit]')


def stopped_account_deletion_is_finished(device):
    """6. The app stops while an account is being deleted. The next start finishes, but only if the account is gone."""
    page = device.page
    delete, servers = '**/accounts:delete**', re.compile(r'accounts:lookup|securetoken')
    vault = None

    def stop(reaches_the_server, delete_vault=False):
        held = []

        def cut(route):
            if reaches_the_server:
                assert route.fetch().ok
            held.append(route)  # No answer ever arrives.

        page.route(delete, cut)
        open_delete_account(device, delete_vault).click()
        deadline = time.monotonic() + 20
        while not held and time.monotonic() < deadline:
            page.wait_for_timeout(50)
        assert held, 'The request to delete the account was never sent'
        page.goto('about:blank')
        page.unroute(delete)

    def owners():
        return [[item['id'], item.get('owner')] for item in device.vaults()]

    # The account still exists: nothing changes, and nobody is signed out.
    device.create_vault(MASTER)
    device.save('Kept after the account')
    vault = device.vaults()[0]['id']
    mine = [[vault, device.identity(device.first)]]
    stop(False)
    page.goto(device.url)
    device.ready()
    assert owners() == mine and device.sessions().keys() == {device.first}, (owners(), device.sessions())
    assert 'deleting' not in json.dumps(device.saved()), device.saved()

    # It is gone, but the server cannot be reached. The vault stays as it is until the server answers.
    device.unlock(MASTER)
    stop(True)
    page.route(servers, lambda route: route.abort())
    page.goto(device.url)
    device.ready()
    assert owners() == mine, owners()
    page.unroute(servers)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert owners() == [[vault, None]] and device.sessions() == {} and device.emails() == [], (owners(), device.saved())

    # Another account can open the vault with its master password, and nobody else's vault was touched.
    device.password(device.second)
    expect(page).to_have_url(device.url, timeout=20000)
    choose_old(page)
    device.unlock(MASTER)
    assert 'Kept after the account' in device.titles()

    # The next start finishes at once, and also deletes the vault when the user chose that.
    stop(True, delete_vault=True)
    page.goto(device.url)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert owners() == [] and device.sessions() == {} and device.emails() == [], (owners(), device.saved())


def changed_password_is_no_deleted_account(device):
    """6. A session that the server refuses for another reason does not count as a deleted account."""
    page = device.page
    device.create_vault(MASTER)
    vault = device.vaults()[0]
    held = []
    page.route('**/accounts:delete**', lambda route: held.append(route))
    open_delete_account(device).click()
    deadline = time.monotonic() + 20
    while not held and time.monotonic() < deadline:
        page.wait_for_timeout(50)
    assert held
    page.goto('about:blank')
    page.unroute('**/accounts:delete**')
    time.sleep(1.1)  # Sessions from before this second end.
    call(f'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/{PROJECT}/accounts:update',
         {'localId': device.ids[device.first], 'validSince': str(int(time.time()))}, owner=True)
    page.goto(device.url)
    page.wait_for_timeout(3000)
    assert device.vaults() == [vault] and device.emails() == [device.first], (device.vaults(), device.saved())


def deleted_account_leaves_no_lost_vault(device):
    """6. Deleting an account offers to delete its vault here. A vault that is kept can still be reached."""
    page = device.page

    def delete_account(delete_vault):
        send = open_delete_account(device, delete_vault)
        expect(page.locator('#delete-account-form')).to_contain_text('lost forever')
        send.click()

    device.create_vault(MASTER)
    device.save('Kept after the account')
    vault = device.vaults()[0]['id']
    delete_account(False)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert [item['id'] for item in device.vaults()] == [vault] and not device.vaults()[0].get('owner')
    assert device.sessions() == {} and device.emails() == []
    device.password(device.second)
    expect(page).to_have_url(device.url, timeout=20000)
    choose_old(page)
    device.unlock(MASTER)
    assert 'Kept after the account' in device.titles()
    device.sync('Link current vault')  # It is a full vault of this account now.
    device.sync()
    page.goto(device.url)
    device.unlock(MASTER)
    page.evaluate(CHANGE_VAULTS, [vault, {'owner': device.identity(device.second)}])
    # With the cloud copy gone, the account can be deleted together with the vault on this device.
    root = f'http://127.0.0.1:8187/emulator/v1/projects/{PROJECT}/databases/(default)/documents/users/{device.ids[device.second]}'
    call(root, method='DELETE')
    page.goto(device.url)
    device.unlock(MASTER)
    delete_account(True)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert device.vaults() == [], device.vaults()


def two_tabs(device):
    """7. Two tabs that finish the first two sign-ins together get different names, and the list matches."""
    page = device.page
    page.goto(device.url + 'auth.html')
    page.evaluate('''async () => { localStorage.clear(); await new Promise(resolve => {
        const deleting = indexedDB.deleteDatabase('firebaseLocalStorageDb'); deleting.onsuccess = deleting.onblocked = resolve; }); }''')
    device.set('slow', '1200')  # Long enough for both to be in the middle of it.
    other = device.open()
    held = []
    for tab, email in ((page, device.first), (other, device.second)):
        tab.goto(device.url + 'auth.html')
        tab.route('**/accounts:signInWithPassword**', lambda route: held.append(route))
        form = tab.locator('#email-sign-in')
        form.locator('[name=email]').fill(email)
        form.locator('[name=password]').fill(PASSWORD)
        form.locator('[value=login]').click()
    page.wait_for_timeout(500)
    assert len(held) == 2, held
    for route in held:
        route.continue_()
    for tab in (page, other):
        expect(tab).to_have_url(device.url, timeout=40000)
    # Neither has a vault yet, so the later sign-in takes the place of the other one, which leaves nothing.
    deadline = time.monotonic() + 30
    while True:
        page.wait_for_timeout(500)
        sessions, accounts = device_sessions(device), device.saved()['accounts']
        expected = {item['email']: '[DEFAULT]' if item.get('first') else item['uid'] for item in accounts}
        if sessions == expected and len(sessions) == 1:
            break
        assert time.monotonic() < deadline, (sessions, accounts)
    for tab in (page, other):
        expect(tab.locator('#lock-email')).to_have_text(accounts[0]['email'], timeout=20000)
    other.close()


def remove_can_be_repeated(device):
    """8. When the fingerprint key cannot be deleted, Remove says that the account is still there, and works again."""
    page = device.page
    key = {'android': 'removeVaultUnlock', 'windows': 'hello_remove'}[device.platform]
    message = page.locator('#remove-account-dialog .form-message')
    device.create_vault(MASTER)
    device.settings('dark', '15', MASTER)
    device.add_on_sign_in_page(device.second)
    device.create_vault(SECOND_MASTER)
    device.settings('dark', '15', SECOND_MASTER)
    # The current account, whose vault is locked for this, and then the other one.
    for left, email in ((2, device.second), (1, device.first)):
        device.ask_to_remove(email)
        device.set('fail', key)
        page.locator('#remove-account-dialog .danger').click()
        expect(message).to_contain_text('The account was not removed', timeout=20000)
        expect(page.locator('#remove-account-dialog')).to_be_visible()
        assert email in device.emails() and len(device.vaults()) == left
        device.set('fail', None)
        page.wait_for_timeout(500)
        expect(page.locator('#remove-account-dialog')).to_be_visible()
        page.locator('#remove-account-dialog .danger').click()
        device.removed(email)
        assert len(device.vaults()) == left - 1
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert device.emails() == [] and device.sessions() == {}


def sessions_end_one_by_one(device):
    """9. A page signs out when the session of its own account ends in another place, and only then."""
    page = device.page
    device.add_on_sign_in_page(device.second)
    # Firebase looks for changes when the window gets the focus, and when another tab reports one.
    end = '''async own => { const db = await new Promise(resolve => { const opening = indexedDB.open('firebaseLocalStorageDb');
            opening.onsuccess = () => resolve(opening.result); });
        const change = db.transaction('firebaseLocalStorage', 'readwrite'), store = change.objectStore('firebaseLocalStorage');
        const keys = await new Promise(resolve => { const reading = store.getAllKeys(); reading.onsuccess = () => resolve(reading.result); });
        const key = keys.find(item => item.startsWith('firebase:authUser:') && item.endsWith('[DEFAULT]') !== own);
        store.delete(key);
        await new Promise(resolve => { change.oncomplete = resolve; });
        db.close();
        window.dispatchEvent(new Event('focus'));
        const channel = new BroadcastChannel('firebase:auth:idb'); channel.postMessage({ key }); channel.close(); }'''
    page.evaluate(end, False)
    page.wait_for_timeout(1500)
    device.ready()
    assert device.sessions().keys() == {device.second}, device.sessions()
    device.uploads_for(device.ids[device.second])
    device.set('fail', 'forget')
    page.evaluate(end, True)
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    device.set('fail', None)
    page.locator('#sign-in-back').click()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    assert device.rows() == [[device.first, '', False], [device.second, 'Logged out', False]]
    device.uploads_for(None)  # The next page takes the sign-in away that this phone could not end before.


def nothing_saved(device, where):
    assert device.sessions() == {} and device.vaults() == [], (where, device.sessions(), device.vaults())
    saved = device.page.evaluate("localStorage.getItem('hirz.accounts')")
    assert not saved or json.loads(saved)['accounts'] == [], (where, saved)
    names = device.page.evaluate("Object.keys(localStorage).filter(key => key.startsWith('hirz.@') || key.startsWith('hirz.approval'))")
    assert names == [], (where, names)


def approval(email, active):
    call(f'{DOCUMENTS}/invitations/{email}?updateMask.fieldPaths=active', {'fields': {'active': {'booleanValue': active}}}, 'PATCH', owner=True)


def first_start_and_log_out(device):
    """The first start and every log out open the sign-in page. A sign-in without a vault leaves nothing behind."""
    page, url = device.page, device.url
    error, back = page.locator('#auth-error'), page.locator('#sign-in-back')
    stranger = 'stranger-' + device.first
    create_user(stranger, invited=False)

    def sign_in_page():
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        expect(page.locator('#google-sign-in')).to_be_enabled(timeout=20000)

    page.goto(url)
    sign_in_page()
    expect(back).to_be_hidden()
    shown = [line.strip() for line in page.locator('main').inner_text().split('\n') if line.strip()]
    assert shown == ['Sign in to HirzPass', 'Sign in with an account approved by HirzPass', 'Continue with Google', 'Email address',
                     'Sync account password', 'Reset sync password', 'Create sync account', 'Sign in'], shown
    # Refused.
    device.password(stranger)
    expect(error).to_contain_text('needs an invitation', timeout=20000)
    nothing_saved(device, 'refused')
    # No network, before and after the password was accepted.
    for servers in ('**/identitytoolkit.googleapis.com/**', '**/127.0.0.1:8187/**'):
        page.goto(url)
        sign_in_page()
        page.route(servers, lambda route: route.abort())
        device.password(device.first)
        expect(error).to_contain_text('Could not complete the request', timeout=30000)
        nothing_saved(device, servers)
        page.unroute(servers)
    # Canceled: Google, and leaving while the server still decides.
    if device.platform == 'web':
        cancel_google(page)
    else:
        page.locator('#google-sign-in').click()
    expect(error).to_have_text('Google sign-in was canceled.', timeout=20000)
    nothing_saved(device, 'Google canceled')
    held = []
    page.route('**/accounts:signInWithPassword**', lambda route: held.append(route))
    device.password(device.first)
    page.wait_for_timeout(300)
    assert held
    page.goto(url)
    sign_in_page()
    page.unroute('**/accounts:signInWithPassword**')  # Only now: a file that still loads would never arrive.
    nothing_saved(device, 'left while waiting')

    # Approved: the page for the first vault. No list shows the account yet, and a restart keeps the page.
    def approved():
        device.password(device.first)
        expect(page).to_have_url(url, timeout=20000)
        expect(page.locator('#lock-title')).to_have_text('Choose a vault', timeout=20000)
        no_vault_here(page)

    approved()
    page.reload()
    no_vault_here(page)
    page.locator('#accounts-open').click()
    expect(page.locator('#accounts-list li')).to_have_count(0)
    page.locator('#lock-cloud').click()  # Given up there.
    page.locator('#sync').get_by_role('button', name='Sign out', exact=True).click()
    sign_in_page()
    expect(back).to_be_hidden()
    nothing_saved(device, 'given up')

    # With a vault the account is saved, and it stays in the list when it is logged out.
    approved()
    device.create_vault(MASTER)
    vault = device.vaults()
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-logout').click()
    sign_in_page()
    expect(back).to_be_hidden()
    for _ in range(2):  # Its vault never opens again without a new sign-in.
        page.goto(url)
        sign_in_page()
        expect(back).to_be_hidden()
    assert device.emails() == [device.first] and device.saved()['accounts'][0]['out'] and device.sessions() == {}
    assert device.vaults() == vault

    # Another account that gives up leaves the first one as it is.
    device.password(device.second)
    expect(page).to_have_url(url, timeout=20000)
    no_vault_here(page)
    page.locator('#accounts-open').click()
    assert device.rows() == [[device.first, 'Logged out', False]]
    device.row(device.first).locator('button').click()
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(device.first))
    device.unlock(MASTER)
    page.wait_for_function(SESSION_COUNT, arg=1, timeout=20000)
    assert device.emails() == [device.first] and set(device.sessions()) == {device.first} and device.vaults() == vault


def refused_accounts_go(device):
    """An update takes refused accounts without a vault out of the list, and no other account."""
    page, name = device.page, uuid.uuid4().hex[:8]
    device.create_vault(MASTER)
    refused, waiting, away, held = (f'{who}-{name}@example.test' for who in ('refused', 'waiting', 'away', 'held'))
    for email in (away, waiting, refused, held):
        device.ids[email] = create_user(email)
        device.add_on_sign_in_page(email)
        if email == held:
            device.create_vault(SECOND_MASTER)
        if email == away:
            device.log_out(away)
            expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    vaults = device.vaults()
    for email in (refused, held, away):  # `away` is logged out, so nobody can tell. It stays.
        approval(email, False)
    # Without an answer nothing changes.
    page.route('**/127.0.0.1:8187/**', lambda route: route.abort())
    page.goto(device.url)
    page.wait_for_timeout(6000)
    assert device.emails() == [device.first, away, waiting, refused, held], device.emails()
    page.unroute('**/127.0.0.1:8187/**')
    page.goto(device.url)
    page.wait_for_function("email => !localStorage.getItem('hirz.accounts').includes(email)", arg=refused, timeout=30000)
    page.wait_for_timeout(2000)
    assert device.emails() == [device.first, away, waiting, held], device.emails()
    # The refused account in use is logged out. It stays in the list, because its vault stays here.
    assert set(device.sessions()) == {device.first, waiting} and device.vaults() == vaults

    # The account in use, refused and without a vault.
    device.add_on_sign_in_page(waiting)
    approval(waiting, False)
    page.goto(device.url)
    device.chooses()
    assert device.emails() == [device.first, away, held] and device.vaults() == vaults
    # A logged-out one, when it tries to sign in again.
    page.goto(device.url + 'auth.html')
    device.password(away)
    expect(page.locator('#auth-error')).to_contain_text('needs an invitation', timeout=20000)
    page.locator('#sign-in-back').click()
    page.wait_for_function("email => !localStorage.getItem('hirz.accounts').includes(email)", arg=away, timeout=30000)
    assert device.emails() == [device.first, held] and device.vaults() == vaults
    expect(device.row(away)).to_have_count(0)


def manage_access(device):
    """Only the account of the owner sees Manage access, under Switch account, and the server refuses everybody else."""
    page, link = device.page, device.page.locator('#access-management')
    owner = 'owner-' + device.first
    token = json.dumps({'sub': owner, 'email': owner, 'email_verified': True})
    made = call('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key', {
        'requestUri': 'http://localhost', 'returnSecureToken': True, 'postBody': f'providerId=google.com&id_token={token}'})
    call(f'{DOCUMENTS}/accessAdmin/owner', {'fields': {'uid': {'stringValue': made['localId']}}}, 'PATCH', owner=True)

    def both_screens(master, seen):
        no_vault_here(page)
        for screen in ('Choose a vault', 'Unlock your vault'):
            expect(page.locator('#lock-title')).to_have_text(screen, timeout=20000)
            expect(page.locator('#accounts-open')).to_be_visible(timeout=20000)
            if seen:
                expect(link).to_be_visible()
                above, below = page.locator('#accounts-open').bounding_box(), link.bounding_box()
                assert above['y'] + above['height'] <= below['y'], (above, below)
                folder = os.getenv('HIRZ_UI_SCREENSHOTS')
                for color in ('light', 'dark') if folder else ():
                    page.evaluate('color => { document.documentElement.dataset.theme = color; }', color)
                    page.wait_for_timeout(400)
                    page.screenshot(path=f'{folder}/{device.platform}-{color}-owner-{screen.split()[0].lower()}.png')
                link.click()
                expect(page.locator('#manage-access')).to_be_visible()
                expect(page.locator('#access-list')).to_contain_text(device.first, timeout=20000)
                page.locator('#manage-access [data-close]').first.click()
            else:
                page.wait_for_timeout(1000)
                expect(link).to_be_hidden()
            page.locator('#accounts-open').click()
            expect(page.locator('#accounts').get_by_role('button', name='Manage access')).to_have_count(0)
            page.locator('#accounts-back').click()
            if screen == 'Choose a vault':
                device.create_vault(master)
                device.lock()

    both_screens(MASTER, False)
    device.set('google', token)
    page.goto(device.url + 'auth.html')
    if device.platform == 'web':
        open_google(page).locator('.js-reuse-account').filter(has_text=owner).evaluate('account => account.click()')
    else:
        page.locator('#google-sign-in').click()
    expect(page).to_have_url(device.url, timeout=20000)
    both_screens(SECOND_MASTER, True)

    # The server, asked directly with the session of the other account.
    session = call('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key',
                   {'email': device.first, 'password': PASSWORD, 'returnSecureToken': True})
    for method, path, body in (('GET', 'invitations', None), ('GET', 'accessAdmin/owner', None),
                               ('PATCH', f'invitations/new-{device.first}', {'fields': {'active': {'booleanValue': True}}})):
        request = Request(f'{DOCUMENTS}/{path}', json.dumps(body).encode() if body else None,
                          {'Authorization': 'Bearer ' + session['idToken'], 'Content-Type': 'application/json'}, method=method)
        try:
            urlopen(request, timeout=10)
            raise AssertionError(f'The server allowed {method} {path}')
        except HTTPError as error:
            assert error.code == 403, (method, path, error.code)


DOCUMENTS = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents'
WITHOUT_ACCOUNT = {first_start_and_log_out}
CHECKS = {
    first_start_and_log_out: ('web', 'android', 'windows'),
    refused_accounts_go: ('web', 'android', 'windows'),
    manage_access: ('web', 'android', 'windows'),
    old_vaults: ('web', 'android', 'windows'),
    vault_picker: ('web', 'android', 'windows'),
    sessions_really_end: ('web', 'android', 'windows'),
    current_log_out_waits: ('web', 'android', 'windows'),
    waiting_logins_stay: ('android',),
    autofill_never_mixes: ('android',),
    sessions_match_the_list: ('web', 'android', 'windows'),
    photo_waits_for_the_owner: ('web', 'android', 'windows'),
    large_picture_fits: ('web', 'android', 'windows'),
    deleted_account_leaves_no_lost_vault: ('web', 'android', 'windows'),
    stopped_account_deletion_is_finished: ('web', 'android', 'windows'),
    changed_password_is_no_deleted_account: ('web', 'android', 'windows'),
    two_tabs: ('web',),
    remove_can_be_repeated: ('android', 'windows'),
    sessions_end_one_by_one: ('web', 'android', 'windows'),
}

if __name__ == '__main__':
    failed = 0
    wanted = sys.argv[1:]
    with sync_playwright() as runner, serve(os.getenv('HIRZ_BUILD', 'dist-emulator')) as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in ('web', 'android', 'windows') if name in wanted] or ('web', 'android', 'windows'):
            chosen = [check for check in CHECKS if check.__name__ in wanted] or list(CHECKS)
            for check in [check for check in chosen if name in CHECKS[check]]:
                started = time.monotonic()
                device = None
                try:
                    device = Case(chromium, address, name, check not in WITHOUT_ACCOUNT)
                    check(device)
                    device.close()
                    print(f'Passed on {name}: {check.__name__} ({time.monotonic() - started:.0f} s)', flush=True)
                except Exception as error:
                    failed += 1
                    where = traceback.extract_tb(error.__traceback__)
                    line = next((item.lineno for item in reversed(where) if item.filename == __file__), 0)
                    print(f'FAILED on {name}: {check.__name__}, line {line}: {str(error)[:600]}', flush=True)
                    if device and os.getenv('HIRZ_UI_SCREENSHOTS'):
                        device.page.screenshot(path=f'{os.environ["HIRZ_UI_SCREENSHOTS"]}/{name}-{check.__name__}.png')
                    if device:
                        device.context.close()
        chromium.close()
    sys.exit(f'{failed} checks failed' if failed else 0)
