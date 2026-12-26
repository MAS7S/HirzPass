"""The unlock, create, empty vault and import screens, and the one box that asks for the master password.

Run with the Firebase emulators, after `npm run build:emulator`: python3 web/tests/unlock-import.py [web] [android] [windows]
HIRZ_UI_SCREENSHOTS names a folder for pictures of every screen, in both themes, as a phone and as a desktop.
"""
import os
import sys
import uuid
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from accounts import Device, PLATFORMS
from extension_browser import MASTER, register, serve

CSV = b'name,url,username,password\nTest login,https://example.test,user@example.test,Example-pass-4821\n'
CHROME_STEPS = ['Open your Google Chrome settings', 'Select Google Password Manager', 'Select Settings, then Export passwords',
                'Save the CSV file', 'Return to HirzPass and upload the file', 'Delete the CSV file after importing']
OTHER_STEPS = ['Export your passwords as CSV', *CHROME_STEPS[-2:]]
SIZES = {'phone': (412, 860), 'desktop': (1280, 800)}


def theme(page, name):
    page.locator('#theme-picker').evaluate(
        "(select, value) => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }", name)
    expect(page.locator('html')).to_have_attribute('data-theme', name)


def picture(page, platform, name):
    folder = os.getenv('HIRZ_UI_SCREENSHOTS')
    if not folder:
        return
    Path(folder).mkdir(parents=True, exist_ok=True)
    page.mouse.move(0, 0)  # A row under the mouse has another color.
    for size, (width, height) in SIZES.items():
        page.set_viewport_size({'width': width, 'height': height})
        for color in ('dark', 'light'):
            theme(page, color)
            page.wait_for_timeout(250)
            page.screenshot(path=str(Path(folder) / f'{platform}-{size}-{color}-{name}.png'), style='#notice { visibility: hidden; }')
    page.set_viewport_size({'width': 390, 'height': 844})


def create_menu(page):
    """Create new: the title, the close button and five rows, mirrored in Arabic. Each row opens its own page."""
    menu = page.locator('#create-item')
    expect(menu.locator('h2')).to_have_text('Create new')
    expect(menu.locator('.sheet-action')).to_have_text(['Password', 'Secure Note', 'Credit Card', 'Contact Info', 'Document'])
    for color, circle in (('light', 'rgb(17, 17, 17)'), ('dark', 'rgb(247, 247, 247)')):
        theme(page, color)
        expect(menu.locator('.close')).to_have_css('background-color', circle)
    for direction in ('rtl', 'ltr'):
        page.evaluate('value => { document.documentElement.dir = value; }', direction)
        lines = [[menu.locator('h2'), menu.locator('.close')]] + [
            [row.locator('.sheet-tile'), row.locator('[data-i18n]'), row.locator('.sheet-more')] for row in menu.locator('.sheet-action').all()]
        assert len(lines) == 6
        for line in lines:
            places = [item.bounding_box()['x'] for item in line]
            assert places == sorted(places, reverse=direction == 'rtl'), (direction, places)
        expect(menu.locator('.sheet-more').first).to_have_css('transform', 'none' if direction == 'rtl' else 'matrix(-1, 0, 0, 1, 0, 0)')
    for kind in ('password', 'note', 'card', 'contact'):
        menu.locator(f'[data-create-item={kind}]').click()
        expect(page.locator('#editor [name=type]')).to_have_value(kind)
        page.locator('#editor [data-close]').first.click()
        expect(page.locator('#editor')).to_be_hidden()
        page.locator('#empty-add').click()
    menu.locator('[data-create-item=document]').click()
    expect(page.locator('#choose-document')).to_be_visible()
    page.locator('#choose-document [data-close]').click()
    expect(page.locator('#choose-document')).to_be_hidden()


def main_buttons(page, main, side, dark_gray='rgb(40, 40, 40)'):
    """The main button is white in the dark theme and black in the light one. The one beside it is gray."""
    for name, color, gray in (('light', 'rgb(17, 17, 17)', 'rgb(230, 232, 235)'), ('dark', 'rgb(247, 247, 247)', dark_gray)):
        theme(page, name)
        if main:
            expect(page.locator(main)).to_have_css('background-color', color)
        if side:
            expect(page.locator(side)).to_have_css('background-color', gray)


def eye(field):
    """Shows and hides what is typed."""
    box = field.locator('xpath=ancestor::*[contains(@class, "eye-field")]')
    button = box.locator('.eye-button')
    expect(field).to_have_attribute('type', 'password')
    expect(button).to_have_accessible_name('Show ' + box.locator('label > span').inner_text())
    button.click()
    expect(field).to_have_attribute('type', 'text')
    expect(button).to_have_attribute('aria-pressed', 'true')
    button.click()
    expect(field).to_have_attribute('type', 'password')


def answer(page, password=MASTER):
    """Answers the box that asks for the master password."""
    box = page.locator('#master-prompt')
    expect(box).to_be_visible()
    box.locator('[name=password]').fill(password)
    box.get_by_role('button', name='Continue').click()


def ask(page, start, still_there):
    """Cancel does nothing, a wrong password stays in the box, and the right one goes on."""
    box = page.locator('#master-prompt')
    start()
    expect(box).to_be_visible()
    expect(box.get_by_role('heading')).to_have_text('Master Password required')
    expect(box).to_contain_text('To continue, enter your Master Password')
    expect(box.locator('[name=password]')).to_be_focused()
    eye(box.locator('[name=password]'))
    box.locator('[name=password]').fill('left behind')
    box.get_by_role('button', name='Cancel').click()
    expect(box).to_be_hidden()
    still_there()
    start()
    expect(box.locator('[name=password]')).to_have_value('')
    answer(page, 'Not the master password')
    expect(box.locator('.form-message')).not_to_have_text('', timeout=20000)
    expect(box.locator('[name=password]')).to_have_value('')
    expect(box).to_be_visible()
    still_there()
    answer(page)
    expect(box).to_be_hidden(timeout=20000)


def run(device):
    page, platform = device.page, device.platform
    email = f'design-{uuid.uuid4().hex[:8]}@example.test'
    register(page, device.url, email)

    # Create your vault: the logo of the app, and an eye in both fields.
    expect(page.locator('#lock-title')).to_have_text('Create your vault')
    expect(page.locator('.auth-logo')).to_be_visible()
    assert page.locator('.auth-logo').evaluate('item => item.naturalWidth > 0 && item.src.endsWith("logo.svg")')
    expect(page.locator('#locked .icon-lock')).to_have_count(0)
    shown = [line.strip() for line in page.locator('#locked').inner_text().split('\n') if line.strip()]
    assert shown == ['Create your vault', 'Use at least 15 characters', 'Vault name', 'Master Password', 'Confirm Master Password',
                     'Import encrypted backup', 'De', email, 'Switch account', 'Create vault'], shown
    expect(page.locator('#profile-field')).to_be_hidden()
    expect(page.locator('#create-back')).to_be_hidden()
    picture(page, platform, 'create-vault-empty')
    # Switch account has Cloud sync, and no account that is still without a vault.
    page.locator('#accounts-open').click()
    expect(page.locator('#accounts-list li')).to_have_count(0)
    expect(page.locator('#lock-options').get_by_role('button')).to_have_text(['Cloud sync'])
    page.locator('#accounts-back').click()
    for field in ('#master', '#master-confirm'):
        page.locator(field).fill(MASTER)
        eye(page.locator(field))
    picture(page, platform, 'create-vault')
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)

    # Empty vault: the name and the bell, and nothing else in the header.
    expect(page.locator('#vault-empty')).to_be_visible()
    expect(page.locator('.top-actions button:visible')).to_have_count(1)
    expect(page.locator('#notifications-open')).to_be_visible()
    expect(page.locator('.compact-brand b')).to_be_visible()
    expect(page.locator('#records .empty')).to_have_count(0)
    expect(page.locator('#search')).to_be_visible()
    expect(page.locator('.compact-brand img')).to_be_hidden()
    for line in ('Start adding items', 'Store passwords and other items in HirzPass'):
        expect(page.locator('#vault-empty')).to_contain_text(line)
    main_buttons(page, '#empty-import', '#empty-add')
    for width, height in ((390, 844), (1280, 800)):  # The panel reaches both edges and the bottom bar, and nothing scrolls.
        page.set_viewport_size({'width': width, 'height': height})
        panel, bar = page.locator('.records-content').bounding_box(), page.locator('#sidebar').bounding_box()
        assert panel['x'] == 0 and panel['width'] == width and abs(panel['y'] + panel['height'] - bar['y']) <= 1, (panel, bar)
        assert page.evaluate('document.documentElement.scrollHeight <= innerHeight')
    page.set_viewport_size({'width': 390, 'height': 844})
    picture(page, platform, 'empty-vault')
    expect(page.locator('#empty-vault-art .icon-layers')).to_be_visible()
    page.locator('#empty-add').click()
    expect(page.locator('#create-item')).to_be_visible()
    picture(page, platform, 'create-new')
    create_menu(page)
    page.locator('#empty-add').click()
    page.locator('#create-item [data-close]').click()

    # Import: each page goes back to the one before it.
    page.locator('#empty-import').click()
    expect(page.locator('#import-data').get_by_role('heading')).to_have_text('Import data into your vault')
    expect(page.locator('#import-data')).to_contain_text('Transfer over existing passwords and other items into HirzPass')
    picture(page, platform, 'import')
    expect(page.locator('svg#import-art')).to_be_visible()
    for source, title, steps in (('chrome', 'Import from Google Chrome', CHROME_STEPS), ('other', 'Import from another app', OTHER_STEPS)):
        page.locator('#import-data').get_by_role('button', name=title).click()
        guide = page.locator('#import-guide')
        expect(guide.get_by_role('heading')).to_have_text(title)
        expect(guide.locator('li:visible')).to_have_text(steps)
        expect(guide.locator('.import-tile .icon:visible')).to_have_count(1)
        opens = guide.get_by_role('button', name='Open Google Chrome')
        if source == 'chrome' and platform != 'web':
            expect(opens).to_be_visible()
            main_buttons(page, '#import-open-chrome', '#import-upload')
        else:
            expect(opens).to_be_hidden()
            main_buttons(page, *((None, '#import-upload') if source == 'chrome' else ('#import-upload', None)))
        picture(page, platform, f'import-{source}')
        guide.locator('[data-close]').click()
        expect(guide).to_be_hidden()
        expect(page.locator('#import-data')).to_be_visible()
    page.locator('[data-import-from=chrome]').click()
    with page.expect_file_chooser() as chooser:
        page.locator('#import-upload').click()
    chooser.value.set_files({'name': 'Chrome.csv', 'mimeType': 'text/csv', 'buffer': CSV})
    page.locator('#import-confirm-btn').click()
    expect(page.locator('dialog:modal')).to_have_count(0, timeout=20000)

    # The first item brings the other buttons back. Switch account is not one of them.
    expect(page.locator('#records')).to_contain_text('Test login')
    expect(page.locator('#vault-empty')).to_be_hidden()
    for button in ('#cloud', '#notifications-open', '#home-options', '#add'):
        expect(page.locator(button)).to_be_visible()
    expect(page.locator('.top-actions #accounts-open')).to_have_count(0)
    picture(page, platform, 'home')

    # Every setting that needs the master password asks in the same box.
    page.locator('[data-tab=profile]').click()
    expect(page.locator('#switch-account')).to_be_visible()
    page.locator('#profile-settings').click()
    screenshots = page.locator('#allow-screenshots')
    if platform == 'web':
        expect(screenshots).to_be_disabled()
    else:
        expect(screenshots).not_to_be_checked()
        ask(page, screenshots.click, lambda: expect(screenshots).not_to_be_checked())
        expect(screenshots).to_be_checked()
        screenshots.click()  # Turning it off needs no password.
        expect(screenshots).not_to_be_checked()
        expect(page.locator('#master-prompt')).to_be_hidden()
    page.remove_locator_handler(page.locator('#recovery-reset-dialog'))  # Here the test opens it itself.
    page.locator('#open-password-recovery').click()
    page.locator('#reset-recovery').click()
    page.locator('#recovery-reset-submit').click()
    main_buttons(page, '#master-prompt .main-button', '#master-prompt .side-button', dark_gray='rgb(66, 66, 68)')
    picture(page, platform, 'password-box')
    page.locator('#master-prompt [data-close]').click()
    ask(page, page.locator('#recovery-reset-submit').click, lambda: expect(page.locator('#recovery-result')).to_be_hidden())
    expect(page.locator('#recovery-result')).to_be_visible(timeout=20000)
    code = page.locator('#recovery-code').inner_text()
    page.locator('#recovery-confirm').click()
    expect(page.locator('#recovery-reset-dialog')).to_be_hidden(timeout=20000)
    page.locator('#password-recovery [data-close]').click()
    quick = page.locator('#biometric-switch')
    ask(page, quick.click, lambda: expect(quick).not_to_be_checked())
    expect(quick).to_be_checked(timeout=20000)
    page.locator('#settings-delete').click()
    page.locator('#session-sheet-submit').click()
    page.locator('#delete-vault-dialog [name=confirm]').check()
    page.locator('#delete-vault-dialog button.danger').click()
    expect(page.locator('#master-prompt')).to_be_visible()
    page.locator('#master-prompt [data-close]').click()
    page.locator('#delete-vault-dialog [data-close]').click()
    # A lock closes the box and leaves nothing in it.
    page.locator('#open-password-recovery').click()
    page.locator('#change-master').click()
    page.locator('#change-master-dialog [name=next]').fill(MASTER + ' two')
    page.locator('#change-master-dialog [name=confirm]').fill(MASTER + ' two')
    page.locator('#change-master-dialog button.primary').click()
    page.locator('#master-prompt [name=password]').fill(MASTER)
    page.evaluate("document.querySelector('#profile-lock').click()")
    expect(page.locator('#locked')).to_be_visible()
    expect(page.locator('dialog:modal')).to_have_count(0)
    expect(page.locator('#master-prompt [name=password]')).to_have_value('')

    # Unlock.
    expect(page.locator('#lock-title')).to_have_text('Unlock your vault')
    expect(page.locator('#lock-email')).to_have_text(email)
    expect(page.locator('#lock-avatar')).to_have_text('De')
    for button in ('Forgot your Master Password?', 'Use fingerprint', 'Switch account', 'Unlock HirzPass'):
        expect(page.locator('#locked').get_by_role('button', name=button, exact=True)).to_be_visible()
    shown = [line.strip() for line in page.locator('#locked').inner_text().split('\n') if line.strip()]
    assert shown == ['Unlock your vault', 'Master Password', 'Forgot your Master Password?', 'Use fingerprint', 'De', email,
                     'Switch account', 'Unlock HirzPass'], shown
    page.locator('#master').fill(MASTER)
    eye(page.locator('#master'))
    main_buttons(page, '#unlock-submit', '#passkey-unlock')
    page.locator('#master').fill('')
    picture(page, platform, 'unlock')
    for width, height in ((390, 844), (1280, 800)):
        page.set_viewport_size({'width': width, 'height': height})
        boxes = [page.locator(item).bounding_box() for item in ('.auth-logo', '#lock-title', '#passkey-unlock', '#lock-account', '#unlock-submit')]
        for box in boxes:
            assert abs(box['x'] + box['width'] / 2 - width / 2) < 2, (width, boxes)
        assert all(one['y'] + one['height'] <= two['y'] for one, two in zip(boxes, boxes[1:])), boxes
        assert boxes[-1]['y'] + boxes[-1]['height'] <= height, boxes
    page.set_viewport_size({'width': 390, 'height': 844})
    # Switch account keeps what the old screen offered.
    expect(page.locator('.app-bar')).to_be_hidden()
    page.locator('#accounts-open').click()
    for button in ('Cloud sync', 'Sign out of vault', 'Create another vault', 'Import encrypted backup'):
        expect(page.locator('#lock-options').get_by_role('button', name=button)).to_be_visible()
    picture(page, platform, 'switch-account')
    page.locator('#new-vault').click()
    expect(page.locator('#lock-options')).to_be_hidden()
    expect(page.locator('#lock-title')).to_have_text('Create your vault')
    # With one vault there is nothing to pick, and Back returns to it.
    expect(page.locator('#profile-field')).to_be_hidden()
    for leave in (lambda: page.locator('#create-back').click(), lambda: page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")):
        leave()
        expect(page.locator('#lock-title')).to_have_text('Unlock your vault')
        page.locator('#accounts-open').click()
        page.locator('#new-vault').click()
        expect(page.locator('#lock-title')).to_have_text('Create your vault')
    page.locator('#create-back').click()
    # Switch account works with one account too, and Back returns.
    page.locator('#accounts-open').click()
    expect(page.locator('#accounts-list li')).to_have_count(1)
    page.locator('#accounts-back').click()
    page.locator('#recover-vault').click()
    page.locator('#recover-form [name=code]').fill(code)
    page.locator('#recover-form [name=password]').fill(MASTER)
    page.locator('#recover-form [name=confirm]').fill(MASTER)
    page.locator('#recover-form button[type=submit]').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=30000)
    assert not device.errors, device.errors


if __name__ == '__main__':
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            opened = Device(chromium, address, name)
            run(opened)
            opened.context.close()
            print(f'Unlock, empty vault, import and password box on {name}: passed', flush=True)
        chromium.close()
