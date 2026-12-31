"""Several accounts on one device: Switch account, Manage accounts, Add account, log out and remove, and that
nothing of one account reaches another. In the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/accounts.py [--upgrade] [web] [android] [windows]
With HIRZ_PREVIOUS, a folder with an older emulator build, --upgrade creates its data with that version.
"""
import json
import os
import sys
import uuid
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from android_store import STORE
from extension_browser import (MASTER, PASSWORD, PROJECT, ROOT, QuietHandler, call, cancel_google, choose_new, confirm_master, create_user, invite,
                               no_vault_here, open_google, serve)

# The secret behind quick unlock belongs to one enrollment, like the real ones. `fixture.google` is the account
# that the Google window of the system returns.
QUICK_UNLOCK = '''const secretOf = id => Array.from({ length: 32 }, (_, at) => id.charCodeAt(at % id.length));
    const calls = [];
    const record = (name, options) => { calls.push([name, options]);
        localStorage.setItem('fixture.calls', JSON.stringify([...JSON.parse(localStorage.getItem('fixture.calls') || '[]'), [name, options]])); };
'''
ANDROID = '(() => {' + QUICK_UNLOCK + '''window.androidBridge = {};
    const methods = ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings',
        'autofillTarget','vaultUnlock','removeVaultUnlock','autofillSuggestions','invalidateFillSnapshot','autofillWaiting',
        'forgetAutofillAccount','autofillDomains','lockFillMemory','keepAutofillSnapshot'];
    // What Android keeps for autofill: the vault of the snapshot, and the vaults that saved logins wait for.
    // AccountSeparationTest.kt checks the same rules in the real code. An older app sends `keep` with `clear`.
    const autofill = change => {
        const kept = { profile: null, waiting: [], ...JSON.parse(localStorage.getItem('fixture.autofill') || '{}') };
        change(kept);
        localStorage.setItem('fixture.autofill', JSON.stringify(kept));
        return kept;
    };
    window.Capacitor = { PluginHeaders: [
        {name:'HirzDevice', methods: methods.map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])},
        {name:'HirzGoogle', methods: [{name:'signIn',rtype:'promise'}]}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async (plugin, method, options) => {
            if (plugin === 'HirzGoogle') {
                const idToken = localStorage.getItem('fixture.google');
                if (!idToken) throw Object.assign(new Error('Canceled'), { code: 'auth/popup-closed-by-user' });
                return { idToken };
            }
            if (localStorage.getItem('fixture.fail') === method) throw new Error('Not possible now');
            if (method === 'autofillSuggestions') autofill(kept => {
                if (!options.clear) kept.profile = options.profile;
                else {
                    if (!options.keep?.includes(kept.profile)) kept.profile = null;
                    if (options.keep) kept.waiting = kept.waiting.filter(id => options.keep.includes(id));
                }
            });
            if (method === 'keepAutofillSnapshot') autofill(kept => { if (!options.profiles.includes(kept.profile)) kept.profile = null; });
            if (method === 'invalidateFillSnapshot') autofill(kept => {
                if (kept.profile === options.profile) kept.profile = null;
                if (options.forget) kept.waiting = kept.waiting.filter(id => id !== options.profile);
            });
            if (method === 'vaultUnlock') return { secret: btoa(String.fromCharCode(...secretOf(options.id))) };
            if (['autofillSuggestions', 'invalidateFillSnapshot', 'forgetAutofillAccount', 'setCaptureAllowed', 'removeVaultUnlock'].includes(method)) {
                record(method, { ...options, records: undefined, rows: options.rows?.length });
            }
            if (method === 'autofillWaiting') return { waiting: autofill(() => {}).waiting.includes(options.profile) };
            if (method === 'autofillDomains') return { domains: [] };
            return {supported:true,enabled:true,changes:[]};
        } };
})();''' + STORE
WINDOWS = '(() => {' + QUICK_UNLOCK + '''globalThis.isTauri = true;
    const callbacks = [], listeners = [];
    globalThis.fixtureEmit = (event, payload) => listeners.filter(item => item.event === event)
        .forEach(item => callbacks[item.handler]({ event, payload }));
    globalThis.__TAURI_INTERNALS__ = { transformCallback: callback => callbacks.push(callback) - 1, async invoke(command, args) {
        if (command === 'plugin:event|listen') return listeners.push(args);
        if (localStorage.getItem('fixture.fail') === command) throw 'Not possible now';
        if (['set_capture_allowed', 'hello_remove'].includes(command)) record(command, args);
        if (command === 'legacy_available') return localStorage.getItem('fixture.legacy') === '1';
        if (command === 'sign_in_google') {
            const token = localStorage.getItem('fixture.google');
            if (!token) throw 'access.windowsGoogleCanceled';
            return token;
        }
        if (command === 'hello_enroll') return { credentialId: args.profileId.padEnd(43, 'C'), protected: [8, 0, 2], secret: secretOf(args.profileId) };
        if (command === 'hello_assert') return secretOf(args.profileId);
        if (command === 'read_store') return JSON.parse(localStorage.getItem('fixture.store')
            || '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}');
        if (command === 'write_store') {
            localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
            return true;
        }
        return 1;
    } };
})();'''
PLATFORMS = {'web': '', 'android': ANDROID, 'windows': WINDOWS}
SECOND_MASTER = 'Another vault passphrase for Sami'
LONG = 'person.with.a.very.long.address.for.this.list@a-long-domain-name.example.test'
TEXT = {
    'en': {'switch': 'Switch account', 'add': 'Add account', 'manage': 'Manage accounts', 'out': 'Logged out',
           'help': 'Log out or remove accounts from this device', 'done': 'Done', 'logout': 'Log out', 'remove': 'Remove',
           'google': 'Continue with Google', 'or': 'or', 'continue': 'Continue'},
    'ar': {'switch': 'تبديل الحساب', 'add': 'إضافة حساب', 'manage': 'إدارة الحسابات', 'out': 'تم تسجيل الخروج',
           'help': 'سجّل الخروج من الحسابات أو أزِلها من هذا الجهاز', 'done': 'تم', 'logout': 'تسجيل الخروج', 'remove': 'إزالة',
           'google': 'المتابعة باستخدام Google', 'or': 'أو', 'continue': 'متابعة'},
}
# Page, cards, text and Remove: the colors of the Profile page.
COLORS = {'dark': ['#1b1b1d', '#2c2c2e', '#ffffff', '#ff8a85'], 'light': ['#f3f6f9', '#ffffff', '#1b2a37', '#d93848']}

# Firebase also writes a row for a moment to test its storage. That is not a session.
SESSIONS = '''async () => {
    const names = (await indexedDB.databases()).map(item => item.name);
    if (!names.includes('firebaseLocalStorageDb')) return {};
    let missing = false; // The app can be about to create it.
    const db = await new Promise((resolve, reject) => { const opening = indexedDB.open('firebaseLocalStorageDb');
        opening.onupgradeneeded = () => { missing = true; opening.transaction.abort(); };
        opening.onsuccess = () => resolve(opening.result); opening.onerror = () => missing ? resolve(null) : reject(opening.error); });
    if (!db) return {};
    const all = await new Promise(resolve => { const reading = db.transaction('firebaseLocalStorage')
        .objectStore('firebaseLocalStorage').getAll(); reading.onsuccess = () => resolve(reading.result); });
    db.close();
    return Object.fromEntries(all.filter(item => item.fbase_key.startsWith('firebase:authUser:')).map(item => [item.value.email, item.fbase_key.split(':').pop()]));
}'''
VAULTS = '''async () => {
    if (localStorage.getItem('fixture.store')) return JSON.parse(localStorage.getItem('fixture.store')).data.vaults
        .map(item => ({ id: item.id, owner: item.cloud || item.owner }));
    if (globalThis.isTauri) return []; // Nothing was saved yet.
    const db = await new Promise(resolve => { const opening = indexedDB.open('password-vault');
        opening.onsuccess = () => resolve(opening.result); });
    const all = await new Promise(resolve => { const reading = db.transaction('vaults').objectStore('vaults').getAll();
        reading.onsuccess = () => resolve(reading.result); });
    db.close();
    return all.map(item => ({ id: item.id, owner: item.cloud || item.owner }));
}'''


def rgb(color):
    return 'rgb({}, {}, {})'.format(*(int(color[at:at + 2], 16) for at in (1, 3, 5)))


def cloud(uid):
    """How many records the cloud vault of an account holds, or None without a vault."""
    root = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/users/{uid}/vault'
    headers = call(root, method='GET', owner=True).get('documents', [])
    if not headers:
        return None
    return len(call(root + '/header/records?pageSize=300', method='GET', owner=True).get('documents', []))


class Device:
    """One browser with the app, seen as one platform."""

    def __init__(self, browser, url, platform, regular_sync=True):
        self.platform = platform
        self.url = url.replace('127.0.0.1', 'localhost') if platform == 'web' else url  # Passkeys need a name.
        self.context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
        self.context.add_init_script(PLATFORMS[platform])
        if not regular_sync:
            self.context.add_init_script('''const every = window.setInterval;
                window.setInterval = (work, time, ...rest) => time === 300000 ? 0 : every(work, time, ...rest);''')
        self.errors = []
        self.page = self.open()
        if platform == 'web':
            devtools = self.context.new_cdp_session(self.page)
            devtools.send('WebAuthn.enable')
            devtools.send('WebAuthn.addVirtualAuthenticator', {'options': {
                'protocol': 'ctap2', 'ctap2Version': 'ctap2_1', 'transport': 'internal', 'hasResidentKey': True,
                'hasUserVerification': True, 'hasPrf': True, 'isUserVerified': True, 'automaticPresenceSimulation': True}})

    def uploads_for(self, uid):
        """Android can upload for this account in the background, or for nobody. The other platforms never keep a sign-in for it."""
        wanted = [PROJECT, uid] if uid and self.platform == 'android' else None
        self.page.wait_for_function("""wanted => {
            const saved = JSON.parse(localStorage.getItem('fixture.sync'));
            return JSON.stringify(saved && [saved.project, saved.uid]) === JSON.stringify(wanted) && (!saved || saved.refreshToken.length > 20);
        }""", arg=wanted, timeout=20000)

    def open(self):
        page = self.context.new_page()
        page.set_default_timeout(10000)
        page.on('pageerror', lambda error: self.errors.append(str(error)))
        # A synced vault without a recovery code asks for one the first time it opens on a device.
        page.add_locator_handler(page.locator('#recovery-reset-dialog'), lambda: page.locator('#recovery-later').click())
        return page

    def sessions(self):
        return self.page.evaluate(SESSIONS)

    def vaults(self):
        return self.page.evaluate(VAULTS)

    def saved(self):
        return json.loads(self.page.evaluate("localStorage.getItem('hirz.accounts')"))

    def state(self):
        """Everything that must stay the same when adding an account is canceled or fails."""
        settings = self.page.evaluate('''Object.fromEntries(Object.entries(localStorage)
            .filter(([key]) => !key.startsWith('fixture.')))''')
        return settings, self.sessions(), self.vaults()

    def sign_in_first(self, email):
        page = self.page
        page.goto(self.url + 'auth.html')
        self.password(email)
        expect(page).to_have_url(self.url, timeout=20000)

    def password(self, email, password=PASSWORD):
        form = self.page.locator('#email-sign-in')
        form.locator('[name=email]').fill(email)
        form.locator('[name=password]').fill(password)
        form.locator('[value=login]').click()

    def create_vault(self, master):
        page = self.page
        choose_new(page)
        page.locator('#master').fill(master)
        page.locator('#master-confirm').fill(master)
        page.locator('#unlock-submit').click()
        self.unlocked()

    def unlock(self, master):
        self.page.locator('#master').fill(master)
        self.page.locator('#unlock-submit').click()
        self.unlocked()

    def unlocked(self):
        expect(self.page.locator('#shell')).to_have_attribute('data-view', 'unlocked', timeout=20000)

    def save(self, title):
        page = self.page
        page.locator('[data-tab=home]:visible').click()
        page.locator('#add:visible, #empty-add:visible').click()
        page.locator('.sheet-action[data-create-item=password]').click()
        page.locator('#editor [name=title]').fill(title)
        page.locator('#editor [name=username]').fill('person@example.test')
        page.get_by_role('button', name='Save account').click()
        expect(page.locator('#records')).to_contain_text(title)

    def sync(self, button='Sync now'):
        page = self.page
        page.locator('[data-tab=home]:visible').click()
        page.locator('#cloud').click()
        page.get_by_role('button', name=button, exact=True).click()
        page.wait_for_function('''() => !document.querySelector('#sync').open
            || document.querySelector('#sync .form-message').textContent''', timeout=25000)
        if button != 'Sync now' and page.locator('#sync').is_visible():
            # The first sync right after linking can say that the vaults do not match. The likely reason is that
            # Firebase answers from the open watch, which has not seen the new vault yet. The next sync works.
            page.get_by_role('button', name='Sync now', exact=True).click()
        expect(page.locator('#sync')).to_be_hidden(timeout=25000)

    def settings(self, theme, autolock, quick_unlock):
        page = self.page
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#profile-settings').click()
        page.locator('#theme-picker').select_option(theme)
        page.locator('#autolock-minutes').select_option(autolock)
        if quick_unlock:
            page.locator('#biometric-switch').click()
            confirm_master(page, quick_unlock)
            expect(page.locator('#biometric-switch')).to_be_checked(timeout=20000)
        page.locator('#security-settings [data-close]').first.click()

    def current_settings(self):
        page = self.page
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#profile-settings').click()
        seen = [page.locator('#theme-picker').input_value(), page.locator('#autolock-minutes').input_value(),
                page.locator('#biometric-switch').is_checked()]
        page.locator('#security-settings [data-close]').first.click()
        return seen

    def switch_page(self):
        page = self.page
        if not page.locator('#switch-account').is_visible():
            page.locator('[data-tab=profile]:visible').click()
        page.locator('#switch-account').click()
        expect(page.locator('#accounts-title')).to_have_text('Switch account')

    def row(self, email):
        return self.page.locator('#accounts-list li').filter(has_text=email)

    def rows(self):
        """Each account in the list, with the current one marked."""
        return self.page.locator('#accounts-list li').evaluate_all('''rows => rows.map(row => [
            row.querySelector('bdi').textContent, row.querySelector('small')?.textContent ?? '',
            Boolean(row.querySelector('[aria-current=true] .icon-symbol-check-circle'))])''')

    def sheet(self, email):
        self.row(email).locator('.account-more').click()
        expect(self.page.locator('#account-sheet')).to_be_visible()

    def new_page_after(self, press):
        """Another account opens as a new page, so nothing of the one before stays in memory."""
        self.page.evaluate('window.sameDocument = true')
        press()
        self.page.wait_for_function('() => !window.sameDocument && document.readyState === "complete"', timeout=20000)

    def titles(self):
        self.page.locator('[data-tab=home]:visible').click()
        return self.page.locator('#records').text_content()  # The inner text leaves out rows that are not drawn yet.

    def close(self):
        assert not self.errors, (self.platform, self.errors)
        self.context.close()


def android_back(page):
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")


def cloud_sync_opens_during_the_check(device):
    """The vault opens before the server has answered. Cloud sync opens then as well, says so, and goes on by itself."""
    page = device.page
    # The answer about the account, and before that the code that asks for it.
    for part in ('**/securetoken.googleapis.com/**', '**/assets/**/firebase-*.js'):
        held = []
        page.route(part, lambda route: held.append(route))
        page.reload()
        device.unlocked()
        while not held:
            page.wait_for_timeout(50)
        page.locator('#cloud').click()
        expect(page.locator('#sync')).to_be_visible()
        expect(page.locator('#sync-status')).to_have_text('Checking invitation status…')
        expect(page.get_by_role('button', name='Sync now', exact=True)).to_be_hidden()
        for route in held:
            route.continue_()
        page.unroute(part)
        expect(page.get_by_role('button', name='Sync now', exact=True)).to_be_visible(timeout=20000)
        assert page.url == device.url
        page.locator('#sync [data-close]').first.click()
        device.unlocked()


def sync_after_a_lost_connection(device, uid):
    """Sync now works as soon as the server can be reached again, although Firestore itself would wait longer."""
    page = device.page
    message = page.locator('#sync .form-message')
    server, before, tries = '**/127.0.0.1:8187/**', cloud(uid), []

    def refuse(route):
        if '/Listen/' in route.request.url:
            tries.append(route)
        route.abort()

    page.route(server, refuse)
    device.save('Saved without a connection')
    page.locator('#cloud').click()
    page.get_by_role('button', name='Sync now', exact=True).click()
    expect(message).not_to_be_empty(timeout=45000)
    assert cloud(uid) == before
    tries.clear()
    while len(tries) < 3:  # Right after a try that failed, the wait for the next one is the longest.
        page.wait_for_timeout(20)
    page.unroute(server)
    page.get_by_role('button', name='Sync now', exact=True).click()
    expect(page.locator('#sync')).to_be_hidden(timeout=25000)
    assert cloud(uid) == before + 1


def another_device_shows_it_at_once(browser, url, device, first):
    """An open vault shows what another device uploads without its regular sync, which is switched off here."""
    other = Device(browser, url, device.platform, regular_sync=False)
    other.sign_in_first(first)
    other.page.locator('#choose-download').click()
    expect(other.page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=25000)
    other.unlock(MASTER)
    records = other.page.locator('#records')
    expect(records).to_contain_text('Saved without a connection', timeout=20000)
    for title in ('Seen at once', 'Seen at once again'):
        device.save(title)
        expect(records).to_contain_text(title, timeout=10000)
    # Nobody looks at a hidden page, so it reads nothing. It shows the change when it comes back.
    other.page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => true})")
    device.save('Saved while hidden')
    other.page.wait_for_timeout(3000)
    expect(records).not_to_contain_text('Saved while hidden')
    other.page.evaluate("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))")
    expect(records).to_contain_text('Saved while hidden', timeout=10000)
    # A locked vault shows the change as soon as it opens.
    other.page.locator('[data-tab=profile]:visible').click()
    other.page.locator('#profile-lock').click()
    device.save('Saved while locked')
    other.unlock(MASTER)
    expect(records).to_contain_text('Saved while locked', timeout=20000)
    device.save('Seen after a lock')
    expect(records).to_contain_text('Seen after a lock', timeout=10000)
    other.close()


def opening_signs_nobody_out(device, first):
    page = device.page
    before = device.state()
    device.switch_page()
    assert device.rows() == [[first, '', True]], device.rows()
    assert page.url == device.url and device.state() == before
    device.unlocked()
    expect(page.locator('#accounts-title')).to_be_focused()
    page.locator('#accounts-back').click()
    expect(page.locator('#switch-account')).to_be_focused()
    # The row of the current account and every kind of Back lead to the Profile page as well.
    for leave in (lambda: device.row(first).locator('button').click(), lambda: android_back(page),
                  lambda: page.keyboard.press('Alt+ArrowLeft'), page.go_back):
        page.locator('#switch-account').click()
        leave()
        expect(page.locator('#switch-account')).to_be_visible()
    assert device.state() == before
    device.unlocked()


def cancel_or_fail_changes_nothing(device, first, second, stranger):
    page = device.page
    error = page.locator('#auth-error')
    device.switch_page()
    before = device.state()

    def unchanged(where):
        assert device.state() == before, (device.platform, where)
        device.unlocked()

    # One step back at a time, with the email still there in between.
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(second)
    page.locator('#account-email button').click()
    expect(page.locator('#email-sign-in [name=email]')).to_have_value(second)
    expect(page.locator('#email-sign-in [name=password]')).to_be_focused()
    page.locator('#email-sign-in [name=password]').fill('half typed')
    android_back(page)
    expect(page.locator('#account-email [name=email]')).to_have_value(second)
    assert page.locator('#email-sign-in [name=password]').input_value() == ''
    android_back(page)
    expect(page.locator('#accounts-add')).to_be_focused()
    unchanged('back')

    page.locator('#accounts-add').click()
    expect(page.locator('#account-email [name=email]')).to_have_value('')
    page.locator('#account-email [name=email]').fill(second)
    page.locator('#account-email button').click()
    device.password(second, 'Not the right password')
    expect(error).not_to_have_text('')
    unchanged('wrong password')
    # Signed in to Firebase, but not invited: it cannot take the place of an account that works.
    device.password(stranger)
    expect(error).to_contain_text('needs an invitation', timeout=20000)
    unchanged('not invited')
    # No connection.
    page.route('**/identitytoolkit.googleapis.com/**', lambda route: route.abort())
    device.password(second)
    expect(error).to_contain_text('Could not complete the request', timeout=20000)
    page.unroute('**/identitytoolkit.googleapis.com/**')
    unchanged('offline')
    # Leaving while the answer is still on its way.
    held = []
    page.route('**/accounts:signInWithPassword**', lambda route: held.append(route))
    device.password(second)
    page.wait_for_timeout(300)
    page.locator('#accounts-back').click()
    page.locator('#accounts-back').click()
    expect(page.locator('#accounts-title')).to_have_text('Switch account')
    assert held
    held[0].continue_()
    page.wait_for_timeout(1500)
    page.unroute('**/accounts:signInWithPassword**')
    assert device.rows() == [[first, '', True]]
    unchanged('left while waiting')
    # Google, canceled.
    page.locator('#accounts-add').click()
    page.locator('#google-sign-in').click()
    if device.platform == 'web':
        expect(page).to_have_url(device.url + 'auth.html')
        expect(page.locator('#email-sign-in')).to_be_hidden()
        expect(page.locator('#google-sign-in')).to_be_focused()
        cancel_google(page)
        expect(error).to_have_text('Google sign-in was canceled.', timeout=20000)
        page.get_by_role('link', name='Back to HirzPass').click()
        expect(page).to_have_url(device.url)
        device.unlocked()  # With the quick unlock of the same account: the page had to close its vault.
        device.switch_page()
    else:
        expect(error).to_have_text('Google sign-in was canceled.', timeout=20000)
        expect(page.locator('#google-sign-in')).to_be_enabled()
        page.locator('#accounts-back').click()
    unchanged('Google canceled')
    page.locator('#accounts-back').click()


def add_second(device, first, second):
    page = device.page
    device.switch_page()
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(second)
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(second))
    # The second account starts empty, and the first is still signed in under its old name.
    no_vault_here(page)
    expect(page.locator('#profile-field')).to_be_hidden()
    expect(page.locator('#passkey-unlock')).to_be_hidden()
    sessions = device.sessions()
    assert sessions[first] == '[DEFAULT]' and set(sessions) == {first, second}, sessions
    # From the lock screen, the first account is one step away.
    # The second one is saved with its first vault, so no list shows it before that.
    page.locator('#accounts-open').click()
    assert device.rows() == [[first, '', False]]
    page.locator('#accounts-back').click()
    choose_new(page)


def watch(page, needles):
    """The requests from now on that carry one of the given texts."""
    seen = []
    page.on('request', lambda request: seen.append(request.url) if any(
        needle in request.url or needle in (request.post_data_buffer or b'').decode('utf-8', 'replace')
        for needle in needles) else None)
    return seen


def switching_keeps_accounts_apart(device, first, second, ids):
    page = device.page
    device.settings('light', '30', None)
    device.save('Sami login')
    device.sync('Link current vault')
    device.sync()
    counts = {email: cloud(ids[email]) for email in (first, second)}
    owners = {item['owner']: item['id'] for item in device.vaults()}
    assert owners == {f'{PROJECT}:{ids[email]}': owners[f'{PROJECT}:{ids[email]}'] for email in (first, second)}, owners

    # To the first account: its own fingerprint opens its own vault, with its own settings.
    device.switch_page()
    page.evaluate("localStorage.removeItem('fixture.calls')")
    leaked = watch(page, [ids[second], second])
    device.new_page_after(lambda: device.row(first).locator('button').click())
    device.unlocked()
    assert 'Ahmed login' in device.titles() and 'Sami' not in page.content()
    expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    assert device.current_settings() == ['dark', '15', True], device.current_settings()
    if device.platform == 'android':
        calls = json.loads(page.evaluate("localStorage.getItem('fixture.calls')"))
        # Autofill stops with the switch. web/tests/account-safety.py checks when, and that waiting logins stay.
        assert ['autofillSuggestions', {'clear': True}] in calls, calls
        filled = [options for name, options in calls if name == 'autofillSuggestions' and not options.get('clear')]
        assert filled and all(item['profile'] == owners[f'{PROJECT}:{ids[first]}'] and item['account'] == '' for item in filled), filled
    device.uploads_for(ids[first])
    device.save('Ahmed second login')
    device.sync()
    assert cloud(ids[first]) == counts[first] + 1 and cloud(ids[second]) == counts[second]
    assert not leaked, leaked

    # And back. The second account has no fingerprint, so only its own master password opens it.
    device.switch_page()
    leaked = watch(page, [ids[first], first])
    device.new_page_after(lambda: device.row(second).locator('button').click())
    expect(page.locator('#master')).to_be_visible(timeout=20000)
    expect(page.locator('#passkey-unlock')).to_be_hidden()
    page.locator('#master').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#notice')).to_be_visible(timeout=20000)
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    device.unlock(SECOND_MASTER)
    assert 'Sami login' in device.titles() and 'Ahmed' not in page.content()
    assert device.current_settings() == ['light', '30', False], device.current_settings()
    device.uploads_for(ids[second])
    device.sync()
    assert cloud(ids[first]) == counts[first] + 1 and cloud(ids[second]) == counts[second]
    assert not leaked, leaked


def another_tab_follows(device, first, second):
    """A switch in one tab locks the other one, which then opens the same account."""
    page = device.page
    other = device.open()
    other.goto(device.url)
    expect(other.locator('#master')).to_be_visible(timeout=20000)
    other.locator('#master').fill(SECOND_MASTER)
    other.locator('#unlock-submit').click()
    expect(other.locator('#records')).to_contain_text('Sami login', timeout=20000)
    other.evaluate('window.sameDocument = true')
    device.switch_page()
    device.new_page_after(lambda: device.row(first).locator('button').click())
    other.wait_for_function('() => !window.sameDocument && document.readyState === "complete"', timeout=20000)
    expect(other.locator('html')).to_have_attribute('data-theme', 'dark')
    assert 'Sami login' not in other.content()
    other.close()
    device.unlocked()


def log_out_and_remove(device, first, second, ids):
    page = device.page
    counts = {email: cloud(ids[email]) for email in (first, second)}
    vaults = device.vaults()
    # Log out of the account that is not open.
    device.switch_page()
    page.locator('#accounts-manage').click()
    assert device.rows() == [[first, '', False], [second, '', False]]
    if device.platform == 'android':  # Nobody counts as logged out while Android may still upload for the account.
        page.evaluate("localStorage.setItem('fixture.fail', 'forget')")
        device.sheet(second)
        page.locator('#account-log-out').click()
        expect(page.locator('#notice')).to_contain_text('could not confirm', timeout=20000)
        assert device.rows() == [[first, '', False], [second, '', False]] and set(device.sessions()) == {first, second}
        page.evaluate("localStorage.removeItem('fixture.fail')")
        page.reload()
        device.unlocked()
        device.switch_page()
        page.locator('#accounts-manage').click()
    device.sheet(second)
    expect(page.locator('#account-log-out')).to_be_visible()
    page.locator('#account-log-out').click()
    expect(device.row(second)).to_contain_text('Logged out')
    assert set(device.sessions()) == {first} and device.vaults() == vaults
    device.unlocked()
    device.uploads_for(ids[first])
    device.sheet(second)
    expect(page.locator('#account-log-out')).to_be_hidden()
    android_back(page)
    expect(page.locator('#account-sheet')).to_be_hidden()
    page.locator('#accounts-done').click()

    # Signing in again needs the password of that account, and brings back its vault on this device.
    device.row(second).locator('button').click()
    expect(page.locator('#accounts-title')).to_have_text('Sign in')
    expect(page.locator('#account-email [name=email]')).to_have_value(second)
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(second))
    device.unlock(SECOND_MASTER)
    assert set(device.sessions()) == {first, second}

    # Log out on the Profile page: this account only. The sign-in page opens, and its Back leads to the other account.
    device.uploads_for(ids[second])
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-logout').click()
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    device.uploads_for(None)
    page.locator('#sign-in-back').click()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    expect(page.locator('#accounts-back')).to_be_hidden()
    expect(page.locator('#sidebar')).to_be_hidden()
    assert device.rows() == [[first, '', False], [second, 'Logged out', False]]
    assert set(device.sessions()) == {first} and page.url == device.url
    page.reload()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    device.new_page_after(lambda: device.row(first).locator('button').click())
    device.unlocked()

    # Changes that are not synced yet: a clear warning first, and Cancel keeps everything.
    page.route('**/127.0.0.1:8187/**', lambda route: route.abort())
    device.save('Not synced yet')
    device.switch_page()
    page.locator('#accounts-manage').click()
    device.sheet(first)
    page.locator('#account-remove').click()
    warning = page.locator('#remove-account-warning')
    expect(page.locator('#remove-account-dialog')).to_be_visible()
    expect(page.locator('#remove-account-email')).to_have_text(first)
    expect(warning).to_contain_text('not synced yet')
    page.locator('#remove-account-dialog').get_by_role('button', name='Cancel').click()
    assert len(device.vaults()) == 2 and set(device.sessions()) == {first}
    page.unroute('**/127.0.0.1:8187/**')
    page.locator('#accounts-done').click()
    page.locator('#accounts-back').click()
    device.sync()
    assert cloud(ids[first]) == counts[first] + 1
    counts[first] += 1

    # Remove the logged-out one. Everything is synced, so there is no warning.
    device.switch_page()
    page.locator('#accounts-manage').click()
    if device.platform == 'android':  # A login that Android saved while the vault was locked counts as well.
        page.evaluate('''id => localStorage.setItem('fixture.autofill', JSON.stringify(
            { ...JSON.parse(localStorage.getItem('fixture.autofill')), waiting: [id] }))''',
                      next(item['id'] for item in device.vaults() if item['owner'].endswith(ids[second])))
        device.sheet(second)
        page.locator('#account-remove').click()
        expect(warning).to_contain_text('not synced yet')
        page.locator('#remove-account-dialog').get_by_role('button', name='Cancel').click()
        page.evaluate('''() => localStorage.setItem('fixture.autofill', JSON.stringify(
            { ...JSON.parse(localStorage.getItem('fixture.autofill')), waiting: [] }))''')
    device.sheet(second)
    page.locator('#account-remove').click()
    expect(page.locator('#remove-account-dialog')).to_be_visible()
    expect(warning).to_be_hidden()
    page.locator('#remove-account-dialog .danger').click()
    expect(page.locator('#remove-account-dialog')).to_be_hidden(timeout=20000)
    assert device.rows() == [[first, '', False]]
    assert [item['owner'] for item in device.vaults()] == [f'{PROJECT}:{ids[first]}']
    assert not page.evaluate('uid => Object.keys(localStorage).filter(key => key.includes(uid))', ids[second])
    assert {email: cloud(ids[email]) for email in counts} == counts
    device.unlocked()
    page.locator('#accounts-done').click()
    page.locator('#accounts-back').click()
    assert device.current_settings() == ['dark', '15', True] and 'Ahmed login' in device.titles()

    # The cloud vault of the removed account opens again with its own master password.
    add_second(device, first, second)
    page.locator('#accounts-open').click()
    page.locator('#lock-cloud').click()
    page.get_by_role('button', name='Download cloud vault').click()
    expect(page.locator('#sync')).to_be_hidden(timeout=25000)
    device.unlock(SECOND_MASTER)
    assert 'Sami login' in device.titles()

    # Remove the open one: the other stays, and the user chooses.
    device.switch_page()
    page.locator('#accounts-manage').click()
    device.sheet(second)
    page.locator('#account-remove').click()
    page.locator('#remove-account-dialog .danger').click()
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    expect(page.locator('#shell')).to_have_attribute('data-view', 'locked')
    assert device.rows() == [[first, '', False]] and set(device.sessions()) == {first}
    assert {email: cloud(ids[email]) for email in counts} == counts
    device.new_page_after(lambda: device.row(first).locator('button').click())
    device.unlocked()


def google(device, first, ids):
    """Continue with Google, and an account that is already on the device."""
    page = device.page
    third = f'lina-{uuid.uuid4().hex[:8]}@example.test'
    token = json.dumps({'sub': third, 'email': third, 'email_verified': True})
    made = call('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key', {
        'requestUri': 'http://localhost', 'returnSecureToken': True, 'postBody': f'providerId=google.com&id_token={token}'})
    invite(third)
    ids[third] = made['localId']

    def choose():
        page.locator('#google-sign-in').click()
        if device.platform == 'web':
            expect(page).to_have_url(device.url + 'auth.html')
            open_google(page).locator('.js-reuse-account').filter(has_text=third).evaluate('account => account.click()')
            expect(page).to_have_url(device.url, timeout=20000)

    page.evaluate("token => localStorage.setItem('fixture.google', token)", token)
    device.switch_page()
    page.locator('#accounts-add').click()
    device.new_page_after(choose)
    no_vault_here(page)
    assert set(device.sessions()) == {first, third}
    device.create_vault(MASTER)
    # Adding the first account once more only switches to it.
    device.switch_page()
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(first)
    page.locator('#account-email button').click()
    device.new_page_after(lambda: device.password(first))
    device.unlocked()
    assert [item['email'] for item in device.saved()['accounts']] == [first, third]
    # Adding the current account leads back to the list.
    device.switch_page()
    page.locator('#accounts-add').click()
    page.locator('#account-email [name=email]').fill(first)
    page.locator('#account-email button').click()
    device.password(first)
    expect(page.locator('#accounts-title')).to_have_text('Switch account', timeout=20000)
    device.unlocked()
    page.locator('#accounts-back').click()


def the_last_log_out(device, first, third):
    page = device.page
    device.switch_page()
    page.locator('#accounts-manage').click()
    device.sheet(third)
    page.locator('#account-remove').click()
    page.locator('#remove-account-dialog .danger').click()
    expect(page.locator('#accounts-list li')).to_have_count(1)
    page.locator('#accounts-done').click()
    page.locator('#accounts-back').click()
    page.locator('#profile-logout').click()
    expect(page).to_have_url(device.url + 'auth.html', timeout=20000)
    assert device.sessions() == {} and len(device.vaults()) == 1
    device.uploads_for(None)
    device.password(first)
    expect(page).to_have_url(device.url, timeout=20000)
    device.unlocked()


DESCRIBE = '''() => {
    const one = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const shown = item => item.getClientRects().length > 0;
    const box = item => { const { left, top, right, bottom, width, height } = item.getBoundingClientRect();
        return { left, top, right, bottom, width, height }; };
    const style = item => getComputedStyle(item);
    const file = item => style(item).maskImage.split('/').pop().replace('")', '');
    const root = one('#account-sheet').open ? one('#account-sheet') : one('#accounts');
    return {
        window: { width: document.documentElement.clientWidth, height: innerHeight, content: document.documentElement.scrollWidth },
        bar: shown(one('.app-bar')), nav: shown(one('#sidebar')) && box(one('#sidebar')),
        title: box(one('#accounts-title')), back: shown(one('#accounts-back')) && { ...box(one('#accounts-back')), flip: style(one('#accounts-back')).transform },
        cards: [...root.querySelectorAll('.profile-card')].filter(shown).map(card => ({ ...box(card), color: style(card).backgroundColor, radius: style(card).borderRadius })),
        rows: [...root.querySelectorAll('.account-row')].filter(shown).map(row => ({ ...box(row), needs: row.scrollWidth, face: box(row.querySelector('.account-face')),
            name: box(row.querySelector('.account-name')), end: row.querySelector(':scope > .icon, :scope > button') && box(row.querySelector(':scope > .icon, :scope > button')) })),
        buttons: [...root.querySelectorAll('button')].filter(shown).map(button => ({ id: button.id || button.className, ...box(button),
            needs: button.scrollWidth, name: button.getAttribute('aria-label') || button.textContent.trim(), color: style(button).color })),
        icons: [...root.querySelectorAll('.icon')].filter(shown).map(file), page: style(root).backgroundColor,
        text: root.innerText.split('\\n').map(line => line.trim()).filter(Boolean), ink: style(one('#accounts-title')).color,
        sheet: root.id === 'account-sheet' && { ...box(root), radius: style(root).borderTopLeftRadius },
    };
}'''


def show(page, size, theme, language, text=1):
    page.set_viewport_size({'width': size[0], 'height': size[1]})
    page.evaluate('''([theme, language, text]) => {
        const change = (id, value) => { const select = document.getElementById(id);
            select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); };
        change('theme-picker', theme);
        change('settings-language', language);
        document.documentElement.style.fontSize = text === 1 ? '' : 15 * text + 'px';
    }''', [theme, language, text])
    expect(page.locator('html')).to_have_attribute('data-theme', theme)


def near(one, other, by=1):
    return abs(one - other) <= by


def check_screen(page, screen, theme, language, accounts, current):
    seen = page.evaluate(DESCRIBE)
    where = (screen, page.viewport_size, theme, language)
    words, window = TEXT[language], seen['window']
    page_color, card_color, ink, danger = map(rgb, COLORS[theme])
    listed = screen in ('switch', 'manage')
    assert window['content'] <= window['width'], (where, window)
    assert not seen['bar'] and seen['page'] == page_color and seen['ink'] == ink, (where, seen['page'], seen['ink'])
    for button in seen['buttons']:
        assert button['height'] >= 44 and button['needs'] <= button['width'] + 1 and button['name'], (where, button)
        assert button['left'] >= 0 and button['right'] <= window['width'], (where, button)
    middle = window['width'] / 2
    for card in seen['cards']:
        assert near(card['left'] + card['width'] / 2, middle) and card['width'] <= 589, (where, card)
        assert card['color'] == card_color and card['radius'] != '0px', (where, card)
    if screen in ('sheet', 'sheet out'):
        account = accounts[current] if screen == 'sheet' else next(item for item in accounts if item.get('out'))
        out = [words['out']] if account.get('out') else []
        choices = [words['remove']] if out else [words['logout'], words['remove']]
        assert near(seen['sheet']['bottom'], window['height']) and seen['sheet']['radius'] != '0px', (where, seen['sheet'])
        assert near(seen['sheet']['width'], min(window['width'], 624)), (where, seen['sheet'])
        assert seen['text'] == [account['email'][0].upper(), account['email'], *out, *choices], (where, seen['text'])
        assert [button['color'] for button in seen['buttons'][1:]] == ([danger] if out else [ink, danger]), (where, seen['buttons'])
        assert seen['icons'] == ['icon-symbol-cancel.svg'], (where, seen['icons'])
        return
    assert near(seen['title']['left'] + seen['title']['width'] / 2, middle), (where, seen['title'])
    if screen == 'manage':
        assert not seen['back'], where
    else:
        at_start = seen['back']['left'] < middle if language == 'en' else seen['back']['left'] > middle
        assert at_start and seen['back']['bottom'] <= seen['title']['top'] + 1, (where, seen['back'], seen['title'])
        assert (seen['back']['flip'] == 'none') == (language == 'en'), where
    if listed:
        assert seen['nav'] and len(seen['rows']) == len(accounts), where
        for row, account in zip(seen['rows'], accounts):
            order = [row['face'], row['name'], *([row['end']] if row['end'] else [])]
            order = order if language == 'en' else order[::-1]
            assert all(before['right'] <= after['left'] for before, after in zip(order, order[1:])), (where, row)
            assert bool(row['end']) == (screen == 'manage' or accounts.index(account) == current), (where, row)
        people = [part for item in accounts for part in
                  (item['email'][0].upper(), item['email'], *([words['out']] if item.get('out') else []))]
        if screen == 'switch':
            assert seen['text'] == [words['switch'], *people, words['add'], words['manage']], (where, seen['text'])
            assert seen['icons'] == ['icon-symbol-back.svg', 'icon-symbol-check-circle.svg', 'icon-symbol-add.svg',
                                     'icon-symbol-manage-accounts.svg'], (where, seen['icons'])
            assert len(seen['cards']) == 2 and near(seen['cards'][0]['width'], seen['cards'][1]['width']), where
            assert seen['cards'][1]['top'] - seen['cards'][0]['bottom'] >= 10, where
        else:
            assert seen['text'] == [words['manage'], words['help'], *people, words['done']], (where, seen['text'])
            assert set(seen['icons']) == {'icon-symbol-more-horiz.svg'} and len(seen['icons']) == len(accounts), where
            done = seen['buttons'][-1]
            assert done['bottom'] <= (seen['nav']['top'] if seen['nav']['top'] else window['height']), (where, done, seen['nav'])
            assert near(done['width'], seen['cards'][0]['width']), (where, done)
    else:
        assert not seen['nav'], where
        assert seen['text'] == [words['add'], words['google'], words['or'], words['continue']], (where, seen['text'])
        assert seen['icons'] == ['icon-symbol-back.svg', 'icon-symbol-mail.svg'], (where, seen['icons'])


def layouts(device, first):
    """The five screens in every size, theme and language, also with long emails, many accounts and large text."""
    page = device.page
    kept = page.evaluate("localStorage.getItem('hirz.accounts')")
    saved = json.loads(kept)
    few = [saved['accounts'][0], {'uid': 'fixture-out', 'email': 'omar@example.test', 'out': True}]
    many = [*few, *({'uid': f'fixture-{at}', 'email': LONG if at % 2 else f'person-{at}@example.test', 'out': at % 3 == 0}
                    for at in range(12))]

    def use(accounts):
        page.evaluate('''accounts => { localStorage.setItem('hirz.accounts', JSON.stringify(accounts));
            window.dispatchEvent(new StorageEvent('storage', { key: 'hirz.accounts' })); }''', {**saved, 'accounts': accounts})

    device.switch_page()
    folder = os.getenv('HIRZ_UI_SCREENSHOTS')
    sizes = {'phone': (390, 844), 'small': (320, 568), 'low': (844, 390), 'desktop': (880, 900)}
    for name, size in sizes.items():
        for theme in ('dark', 'light'):
            for language in ('en', 'ar'):
                for text, accounts in ((1, few), (2, many)):
                    use(accounts)
                    show(page, size, theme, language, text)

                    def check(screen):
                        check_screen(page, screen, theme, language, accounts, 0)
                        if folder and text == 1 and name in ('phone', 'desktop'):
                            Path(folder).mkdir(parents=True, exist_ok=True)
                            page.wait_for_timeout(350)
                            page.screenshot(path=str(Path(folder) / f'{device.platform}-{name}-{theme}-{language}-{screen}.png'))

                    check('switch')
                    page.locator('#accounts-manage').click()
                    check('manage')
                    for screen, row in (('sheet', 0), ('sheet out', 1)):
                        page.locator('.account-more').nth(row).click()
                        page.locator('#account-sheet').evaluate('sheet => Promise.all(sheet.getAnimations().map(item => item.finished))')
                        check(screen)
                        page.locator('#account-sheet .close').click()
                    page.locator('#accounts-done').click()
                    page.locator('#accounts-add').click()
                    check('add')
                    page.locator('#accounts-back').click()
    show(page, sizes['phone'], 'dark', 'en')
    use(few)

    # Keyboard and screen reader: every control in the order on screen, with a visible focus.
    reached = []
    page.locator('#accounts-title').focus()
    for _ in range(4):
        page.keyboard.press('Tab')
        reached.append(page.evaluate('document.activeElement.id || document.activeElement.textContent'))
        assert page.evaluate('getComputedStyle(document.activeElement).outlineStyle') == 'solid', reached
    assert reached == [first[0].upper() + first, 'Oomar@example.testLogged out', 'accounts-add', 'accounts-manage'], reached
    expect(page.locator('#accounts-list [aria-current=true]')).to_have_count(1)
    page.keyboard.press('Enter')
    expect(page.locator('#accounts-title')).to_have_text('Manage accounts')
    page.get_by_role('button', name=f'Options for {first}').press('Enter')
    expect(page.get_by_role('dialog', name=first)).to_be_visible()
    page.keyboard.press('Escape')
    expect(page.get_by_role('button', name=f'Options for {first}')).to_be_focused()
    page.keyboard.press('Alt+ArrowLeft')
    expect(page.locator('#accounts-manage')).to_be_focused()
    page.evaluate("accounts => localStorage.setItem('hirz.accounts', accounts)", kept)
    page.locator('#accounts-back').click()


def accounts_on(browser, url, platform):
    name = uuid.uuid4().hex[:8]
    first, second, stranger = (f'{who}-{name}@example.test' for who in ('ahmed', 'sami', 'stranger'))
    ids = {first: create_user(first), second: create_user(second)}
    create_user(stranger, invited=False)
    device = Device(browser, url, platform)
    device.sign_in_first(first)
    device.create_vault(MASTER)
    device.settings('dark', '15', MASTER)
    device.save('Ahmed login')
    device.sync('Link current vault')
    device.sync()
    cloud_sync_opens_during_the_check(device)
    sync_after_a_lost_connection(device, ids[first])
    another_device_shows_it_at_once(browser, url, device, first)
    opening_signs_nobody_out(device, first)
    layouts(device, first)
    cancel_or_fail_changes_nothing(device, first, second, stranger)
    add_second(device, first, second)
    device.create_vault(SECOND_MASTER)
    switching_keeps_accounts_apart(device, first, second, ids)
    if platform == 'web':
        another_tab_follows(device, first, second)
    else:
        device.switch_page()
        device.new_page_after(lambda: device.row(first).locator('button').click())
        device.unlocked()
    log_out_and_remove(device, first, second, ids)
    google(device, first, ids)
    the_last_log_out(device, first, next(email for email in ids if email.startswith('lina')))
    device.close()
    print(f'Accounts on {platform}: Cloud sync during the check and after a lost connection, changes of another device at once, add, cancel, switch, log out, remove and the five screens passed', flush=True)


WITHOUT_SETTINGS = '''async () => {
    if (globalThis.isTauri) {
        const saved = JSON.parse(localStorage.getItem('fixture.store'));
        for (const item of saved.data.vaults) delete item.settings;
        localStorage.setItem('fixture.store', JSON.stringify(saved));
        return;
    }
    const db = await new Promise(resolve => { const opening = indexedDB.open('password-vault');
        opening.onsuccess = () => resolve(opening.result); });
    const store = db.transaction('vaults', 'readwrite').objectStore('vaults');
    const all = await new Promise(resolve => { const reading = store.getAll(); reading.onsuccess = () => resolve(reading.result); });
    for (const item of all) { delete item.settings; store.put(item); }
    await new Promise(resolve => { store.transaction.oncomplete = resolve; });
    db.close();
}'''


# Where version 0.2.99 keeps things, spelled out, because an update must find them there. None of it moved.
OLD_NAMES = {'hirz-theme': 'dark', 'hirz.autolock': '15'}


@contextmanager
def versions(old, new):
    """One address that serves the old version first and then the new one."""
    if not old:
        with serve(new) as url:
            yield url, lambda: None
        return
    folder = [old]

    class Handler(QuietHandler):
        def translate_path(self, path):
            self.directory = str(ROOT / folder[0])
            return super().translate_path(path)

        def end_headers(self):
            self.send_header('Cache-Control', 'no-store')  # Never the old version from the cache.
            super().end_headers()

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        yield f'http://127.0.0.1:{server.server_port}/', lambda: folder.__setitem__(0, new)
        server.shutdown()


def upgrade_on(browser, platform):
    email = f'upgrade-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    old = os.getenv('HIRZ_PREVIOUS')
    with versions(old, 'dist-emulator') as (url, update):
        device = Device(browser, url, platform)
        page = device.page
        device.sign_in_first(email)
        device.create_vault(MASTER)
        device.settings('dark', '15', MASTER)
        device.save('From before the update')
        device.sync('Link current vault')
        device.sync()
        if old:
            assert page.evaluate("localStorage.getItem('hirz.accounts')") is None, 'This is not an older version'
        if not old:  # The older version saved this setting for the account, and none in the vault.
            page.evaluate(WITHOUT_SETTINGS)
            page.evaluate("localStorage.setItem('hirz.autolock', '15')")
        before = [device.sessions(), device.vaults()]
        assert before[0] == {email: '[DEFAULT]'}, before
        names = page.evaluate('() => ({ ...localStorage })')
        assert {key: names.get(key) for key in OLD_NAMES} == OLD_NAMES, names
        assert names.get(f'hirz.approval.{PROJECT}') == uid and not [key for key in names if key.startswith('hirz.@')], names
        page.goto('about:blank')
        update()
        # Without an older build, take away the one thing that it did not have.
        page.goto(url.replace('127.0.0.1', 'localhost') + 'icons/logo.svg' if platform == 'web' else url + 'icons/logo.svg')
        page.evaluate("localStorage.removeItem('hirz.accounts')")
        page.goto(device.url)
        expect(page.locator('#accounts')).to_have_count(1)  # The new version.
        device.unlocked()  # The fingerprint of before the update opens the same vault, with no sign-in.
        assert 'From before the update' in device.titles()
        assert device.current_settings() == ['dark', '15', True]
        assert [device.sessions(), device.vaults()] == before
        device.switch_page()
        assert device.rows() == [[email, '', True]]
        assert device.saved() == {'active': uid, 'accounts': [{'uid': uid, 'email': email, 'first': True}]}
        page.locator('#accounts-back').click()
        device.save('After the update')
        device.sync()
        assert cloud(uid) >= 2
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#profile-lock').click()
        expect(page.locator('#passkey-unlock')).to_be_visible()
        device.unlock(MASTER)
        device.close()
    print(f'Update on {platform}{" from an older build" if old else ""}: account, vault, settings and fingerprint stay', flush=True)


if __name__ == '__main__':
    with sync_playwright() as runner, serve('dist-emulator') as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            if '--upgrade' in sys.argv:
                upgrade_on(chromium, name)
            else:
                accounts_on(chromium, address, name)
        chromium.close()
