"""The latest page design on the pages that got it last, and the switch and folder window of the device backup.

Run with the Firebase emulators, after `npm run build:emulator`: python3 web/tests/latest-pages.py [web] [android] [windows]
"""
import hashlib
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import PLATFORMS, Device, android_back
from extension_browser import MASTER, confirm_master, create_user, serve

# The folder window of each platform. fixture.folder says what the person does in it, and fixture.windows counts it.
FOLDERS = r'''(() => {
    const get = key => localStorage.getItem('fixture.' + key), set = (key, value) => localStorage.setItem('fixture.' + key, value);
    const opened = () => { set('windows', Number(get('windows') || 0) + 1); return get('folder') !== 'cancel'; };
    const written = name => set('written', (get('written') || '') + name + ' ');
    // The system window covers the app, as on a phone.
    const cover = async () => {
        let hidden = true;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise(done => setTimeout(done, 50));
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
    };
    window.showDirectoryPicker = async () => {
        if (!opened()) throw new DOMException('Closed', 'AbortError');
        return navigator.storage.getDirectory();
    };
    const native = window.Capacitor?.nativePromise, invoke = globalThis.__TAURI_INTERNALS__?.invoke;
    if (native) {
        const methods = window.Capacitor.PluginHeaders.find(plugin => plugin.name === 'HirzDevice').methods;
        for (const name of ['chooseBackupDirectory', 'backupDirectoryPermission', 'writeDeviceBackup']) {
            if (!methods.some(method => method.name === name)) methods.push({ name, rtype: 'promise' });
        }
        window.Capacitor.nativePromise = async (plugin, method, options) => {
            if (method === 'chooseBackupDirectory') {
                await cover();
                return opened() ? { directory: { kind: 'android-saf', treeUri: 'content://folder' } } : { canceled: true };
            }
            if (method === 'backupDirectoryPermission') return { state: 'granted' };
            if (method === 'writeDeviceBackup') { written(options.fileName); return {}; }
            return native(plugin, method, options);
        };
    }
    if (invoke) globalThis.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command === 'choose_backup_directory') return opened()
            ? { directory: { kind: 'windows-dir', path: 'C:\\Backups' } } : { canceled: true };
        if (command === 'backup_directory_permission') return { state: 'granted' };
        if (command === 'write_device_backup') { written(args.fileName); return null; }
        return invoke(command, args);
    };
})();'''

LOOK = '''dialog => {
    const body = dialog.firstElementChild, style = getComputedStyle(dialog), box = body.getBoundingClientRect();
    const arrow = dialog.querySelector('.accounts-back'), title = dialog.querySelector('h2');
    const place = arrow.getBoundingClientRect(), name = title.getBoundingClientRect();
    const rtl = document.documentElement.dir === 'rtl';
    const blue = color => {
        const [r, g, b, a = 1] = color.match(/[\\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
        return a > 0 && b > r + 50 && b > g + 25;
    };
    return {
        full: dialog.clientWidth === innerWidth && dialog.clientHeight === innerHeight && dialog.scrollWidth <= dialog.clientWidth,
        first: body.firstElementChild === arrow && Boolean(arrow.querySelector('.icon-symbol-back')),
        arrow: Math.round(rtl ? box.right - place.right : place.left - box.left),
        center: Math.abs(name.left + name.width / 2 - innerWidth / 2) < 1 && getComputedStyle(title).textAlign === 'center',
        look: [style.backgroundColor, getComputedStyle(title).fontSize, getComputedStyle(title).fontWeight],
        blue: [...dialog.querySelectorAll('*')].filter(item => item.getClientRects().length && !item.closest('.item-icon'))
            .filter(item => { const seen = getComputedStyle(item);
                return blue(seen.color) || blue(seen.backgroundColor) || parseFloat(seen.borderTopWidth) && blue(seen.borderTopColor); })
            .map(item => item.outerHTML.slice(0, 90)),
    };
}'''
BUTTON = '''button => { const style = getComputedStyle(button), root = getComputedStyle(document.documentElement);
    const probe = document.createElement('i'); document.body.append(probe);
    const color = name => { probe.style.color = `var(--${name})`; return getComputedStyle(probe).color; };
    const kind = ['main', 'side'].find(name => style.backgroundColor === color(name) && style.color === color(name + '-ink'));
    probe.remove(); return kind; }'''


def look(page, dialog, reference={}):
    """The page looks like Change master password in both themes and in both directions."""
    for theme in ('dark', 'light'):
        for language in ('ar', 'en'):
            page.evaluate('''([theme, language]) => { document.documentElement.dataset.theme = theme;
                document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'; }''', [theme, language])
            seen = page.locator('#' + dialog).evaluate(LOOK)
            assert seen['full'] and seen['first'] and seen['center'] and seen['arrow'] == -12 and not seen['blue'], (dialog, theme, language, seen)
            key = (page.viewport_size['width'], theme)
            if dialog == 'change-master-dialog':
                reference[key] = seen['look']
            assert seen['look'] == reference[key], (dialog, theme, seen['look'], reference[key])
    page.evaluate("document.documentElement.dataset.theme = 'dark'")


def button_is(page, selector, kind, wide=True):
    button = page.locator(selector)
    assert button.evaluate(BUTTON) == kind, selector
    if wide:
        assert button.evaluate('b => b.offsetWidth === b.closest("form, .form-body").clientWidth'), selector


def at_the_bottom(page, selector):
    box = page.locator(selector).bounding_box()
    assert page.viewport_size['height'] - box['y'] - box['height'] <= 40, (selector, box)


def save_password(page, title, password, website=''):
    page.locator('[data-tab=home]:visible').click()
    page.locator('#add:visible, #empty-add:visible').click()
    page.locator('.sheet-action[data-create-item=password]').click()
    page.locator('#editor [name=title]').fill(title)
    page.locator('#editor [name=password]').fill(password)
    if website:
        page.locator('#editor [name=url]').fill(website)
    page.get_by_role('button', name='Save account').click()
    expect(page.locator('#records')).to_contain_text(title)


def open_settings(page):
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()


def leave(page, dialog, platform):
    if platform == 'android':
        android_back(page)
    else:
        page.locator(f'#{dialog} .accounts-back').click()
    expect(page.locator('#' + dialog)).to_be_hidden()


def tools(page, platform):
    page.locator('[data-tab=tools]:visible').click()
    page.get_by_role('button', name='Password Health', exact=True).click()
    chips = page.locator('#health-filters button')
    expect(chips).to_have_text(['All issues (2)', 'Weak (2)', 'Reused (2)', 'Over 180 days old (0)'])
    look(page, 'password-health')
    assert chips.nth(0).bounding_box()['y'] == chips.nth(1).bounding_box()['y'], 'The filters stand side by side'
    for at in (1, 0):
        chips.nth(at).click()
        assert [chip.evaluate(BUTTON) for chip in chips.all()] == ['main' if n == at else 'side' for n in range(4)]
    rows = page.locator('#health-results .form-card > li')
    expect(rows).to_have_count(2)
    for row in rows.all():
        assert row.locator('.finding-row > *').evaluate_all('items => items.map(item => item.className.split(" ")[0])') == [
            'item-icon', 'finding-copy', 'icon']
        name, issue = row.locator('bdi').bounding_box(), row.locator('small').bounding_box()
        assert issue['y'] >= name['y'] + name['height'] - 1
    expect(rows.first.locator('small')).to_have_text('Weak · Reused')
    # Without an icon of the website, the row shows the first letter.
    for title in ('Garden forum', 'Quiet shop'):
        expect(rows.filter(has_text=title).locator('.item-icon.tone-turquoise > .icon-category-password')).to_have_count(1)
    rows.first.locator('button').click()
    expect(page.locator('#note-view')).to_be_visible()
    page.locator('#note-back').click()
    expect(page.locator('#password-health')).to_be_visible()
    leave(page, 'password-health', platform)

    page.get_by_role('button', name='Data breach scanner').click()
    look(page, 'breach-scanner')
    button_is(page, '#breach-scan-btn', 'main')
    at_the_bottom(page, '#breach-scan-btn')
    page.locator('#breach-scan-btn').click()
    rows = page.locator('#breach-results .form-card > li')
    expect(rows).to_have_count(2)
    expect(rows.first.locator('.finding-row > .item-icon + .finding-copy + .icon-chevron')).to_have_count(1)
    look(page, 'breach-scanner')
    leave(page, 'breach-scanner', platform)

    page.get_by_role('button', name='Emergency Access').click()
    look(page, 'tool-emergency')
    button_is(page, '#emergency-form [type=submit]', 'main')
    button_is(page, '#emergency-import-form [type=submit]', 'side')
    fields = page.locator('#tool-emergency :is(input, select)')
    kinds = fields.evaluate_all('''items => [...new Set(items.map(item => { const style = getComputedStyle(item);
        return [item.offsetHeight, style.backgroundColor, style.borderTopColor, style.borderTopWidth, style.borderRadius].join(); }))]''')
    assert len(kinds) == 1, kinds
    page.locator('#emergency-form [name=title]').fill('Sami')
    page.locator('#emergency-form [name=contactEmail]').fill('name@example.com')
    page.locator('#emergency-form [type=submit]').click()
    expect(page.locator('#emergency-contacts-list .tool-row')).to_have_count(1)
    look(page, 'tool-emergency')
    leave(page, 'tool-emergency', platform)


def device_backup(device):
    page = device.page
    switch, row = page.locator('#device-backup-switch'), page.locator('#device-backup-choose')

    def windows():
        return int(page.evaluate("localStorage.getItem('fixture.windows')") or 0)

    def folder(what):
        page.evaluate("what => { localStorage.setItem('fixture.folder', what); localStorage.setItem('fixture.windows', '0'); }", what)

    def reopen():
        """The setting is saved: it is the same after a restart."""
        page.reload()
        device.unlock(MASTER)
        open_settings(page)

    def quiet(control, on):
        control.click()
        page.wait_for_function("() => localStorage.getItem('fixture.windows') !== '0'")
        expect(switch).to_be_enabled()
        expect(switch).to_be_checked(checked=on)
        expect(page.locator('#shell')).to_have_attribute('data-view', 'unlocked')
        assert windows() == 1

    open_settings(page)
    row.scroll_into_view_if_needed()
    expect(switch).not_to_be_checked()
    assert page.locator('#device-backup').count() == 0  # There is no page in between.
    assert row.evaluate("row => getComputedStyle(row, '::after').content") == 'none'
    same = '''input => { const style = getComputedStyle(input), box = input.getBoundingClientRect();
        return [style.width, style.height, style.backgroundColor, style.borderRadius, box.left]; }'''
    assert switch.evaluate(same) == page.locator('#biometric-switch').evaluate(same)
    # Closing the window changes nothing, from the row and from the switch.
    folder('cancel')
    quiet(row, False)
    folder('cancel')
    quiet(switch, False)
    # Without a folder the switch opens the window first.
    folder('choose')
    quiet(switch, True)
    reopen()
    expect(switch).to_be_checked()
    # Off, and on again with the folder that was chosen before.
    folder('choose')
    switch.click()
    expect(switch).not_to_be_checked()
    reopen()
    expect(switch).not_to_be_checked()
    if device.platform != 'web':
        page.evaluate("localStorage.removeItem('fixture.written')")
        page.locator('#security-settings [data-close]').first.click()
        device.save('While backup is off')
        page.wait_for_timeout(500)
        assert not page.evaluate("localStorage.getItem('fixture.written')")
        open_settings(page)
    switch.click()
    expect(switch).to_be_checked()
    assert windows() == 0
    if device.platform != 'web':
        page.wait_for_function("() => localStorage.getItem('fixture.written')")
    # The row changes the folder, and closing the window keeps the one in use.
    folder('cancel')
    quiet(row, True)
    folder('choose')
    switch.click()
    expect(switch).not_to_be_checked()
    quiet(row, True)  # Choosing a folder turns the backup on.
    page.locator('#security-settings [data-close]').first.click()


def icons(page):
    """One setting has one icon in every place."""
    mask = 'icon => getComputedStyle(icon).maskImage'
    for one, other in [('#open-authenticator .icon', '#authenticator-settings label:has(#authenticator-switch) .icon'),
                       ('#fill-settings .icon', '#open-system-autofill .icon'),
                       ('#note-attach .icon', '#editor-attach-file .icon')]:
        assert page.locator(one).first.evaluate(mask) == page.locator(other).first.evaluate(mask), one


def run(browser, url, platform):
    email = f'pages-{uuid.uuid4().hex[:8]}@example.com'
    create_user(email)
    device = Device(browser, url, platform)
    page = device.page
    device.context.add_init_script(FOLDERS)
    digest = hashlib.sha1(b'password').hexdigest().upper()
    page.route('https://api.pwnedpasswords.com/range/*', lambda route: route.fulfill(
        body=f'{digest[5:]}:7' if route.request.url.endswith(digest[:5]) else ''))
    page.route(lambda address: 'google.com' in address or 'shop.example' in address, lambda route: route.abort())
    device.sign_in_first(email)

    device.create_vault(MASTER)
    save_password(page, 'Garden forum', 'password')
    save_password(page, 'Quiet shop', 'password', 'https://shop.example')
    for width in (390, 880):
        page.set_viewport_size({'width': width, 'height': 844})
        open_settings(page)
        page.locator('#open-password-recovery').click()
        page.locator('#change-master').click()
        look(page, 'change-master-dialog')
        leave(page, 'change-master-dialog', platform)
        page.locator('#password-recovery [data-close]').click()
        page.locator('#security-settings [data-close]').first.click()
        page.locator('[data-tab=home]:visible').click()
        page.locator('#cloud').click()
        look(page, 'sync')
        button_is(page, '#sync-actions button:first-child', 'main')
        button_is(page, '#sync-actions button:last-child', 'side')
        at_the_bottom(page, '#sync-actions button:last-child')
        assert page.locator('#sync p:visible').evaluate_all("lines => lines.every(line => getComputedStyle(line).textAlign === 'center')")
        leave(page, 'sync', platform)
    page.set_viewport_size({'width': 390, 'height': 844})

    tools(page, platform)
    icons(page)
    device_backup(device)

    # Use recovery code opens from the unlock page.
    open_settings(page)
    page.locator('#open-password-recovery').click()
    page.remove_locator_handler(page.locator('#recovery-reset-dialog'))  # Here the code is made, not put off.
    page.locator('#reset-recovery').click()
    page.locator('#recovery-reset-submit').click()
    confirm_master(page)
    page.locator('#recovery-confirm').click(timeout=20000)
    expect(page.locator('#recovery-reset-dialog')).to_be_hidden(timeout=20000)
    page.reload()
    page.locator('#recover-vault').click()
    look(page, 'recover-dialog')
    button_is(page, '#recover-form [type=submit]', 'main')
    at_the_bottom(page, '#recover-form [type=submit]')
    fields = page.locator('#recover-form .eye-field')
    assert [field.locator('.eye-button').count() for field in fields.all()] == [0, 1, 1]
    for at in (1, 2):
        field = fields.nth(at).locator('input')
        field.fill('Something to see')
        eye = fields.nth(at).locator('.eye-button')
        eye.click()
        expect(field).to_have_attribute('type', 'text')
        eye.click()
        expect(field).to_have_attribute('type', 'password')
    leave(page, 'recover-dialog', platform)
    device.close()
    print(f'Latest pages on {platform}: recovery code, Cloud sync, the three tools, one icon for one setting, and the device backup switch', flush=True)


if __name__ == '__main__':
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            run(chromium, address, name)
        chromium.close()
