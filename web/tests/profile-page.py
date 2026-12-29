"""The Profile page: its layout and every button on it, in the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`: python3 web/tests/profile-page.py
"""
import os
import uuid
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from android_store import STORE
from extension_browser import MASTER, choose_new, ROOT, register, serve

ANDROID = '''window.androidBridge = {};
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings','autofillTarget',
         'autofillSuggestions','keepAutofillSnapshot']
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async () => ({supported:true,enabled:true,changes:[]}) };''' + STORE
WINDOWS = '''globalThis.isTauri = true;
    globalThis.__TAURI_INTERNALS__ = { transformCallback: () => 1, async invoke(command, args) {
        if (command === 'legacy_available') return false;
        if (command === 'read_store') return JSON.parse(localStorage.getItem('fixture.store')
            || '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}');
        if (command === 'write_store') {
            localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
            return true;
        }
        return 1;
    } };'''
PLATFORMS = {'web': '', 'android': ANDROID, 'windows': WINDOWS}
LABELS = {'en': ['Switch account', 'Settings', 'Lock app', 'Log out'],
          'ar': ['تبديل الحساب', 'الإعدادات', 'قفل التطبيق', 'تسجيل الخروج']}
ICONS = ['switch-account', 'settings', 'lock', 'logout']
ORDER = ['cloud', 'profile-edit-photo', 'switch-account', 'profile-settings', 'profile-lock', 'profile-logout']
# Top area, panel, cards, text and Log out. The light ones are the colors of the other light pages.
COLORS = {'dark': ['#000000', '#1b1b1d', '#2c2c2e', '#ffffff', '#ff8a85'],
          'light': ['#ffffff', '#f3f6f9', '#ffffff', '#1b2a37', '#d93848']}
LONG = 'person.with.a.very.long.address.for.the.profile.page@a-long-domain-name.example.test'

DESCRIBE = '''() => {
    const one = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const box = item => { const { left, top, right, bottom, width, height } = item.getBoundingClientRect();
        return { left, top, right, bottom, width, height }; };
    const style = item => getComputedStyle(item);
    return {
        window: { width: document.documentElement.clientWidth, height: innerHeight, content: document.documentElement.scrollWidth },
        brand: one('.compact-brand').getClientRects().length, bar: style(one('.app-bar')).backgroundColor,
        cloud: box(one('#cloud')), photo: box(one('#profile-edit-photo')), camera: box(one('.profile-camera')),
        email: box(one('#active-account')), panel: box(one('.profile-menu')), nav: box(one('#sidebar')),
        radius: [style(one('.profile-menu')).borderTopLeftRadius, style(one('.profile-menu')).borderTopRightRadius,
            style(one('.profile-menu')).borderBottomLeftRadius],
        cards: all('.profile-menu .profile-card').map(card => ({ ...box(card), color: style(card).backgroundColor, radius: style(card).borderRadius })),
        buttons: all('.profile-menu button').map(button => ({ ...box(button), color: style(button).color,
            label: box(button.querySelector('[data-i18n]')), icon: box(button.querySelector('.icon')),
            background: style(button).backgroundColor, line: style(button).borderBlockStartWidth, needs: button.scrollWidth })),
        icons: all('.profile-menu .icon, .profile-camera .icon').map(icon => ({ file: style(icon).maskImage, size: style(icon).width + style(icon).height,
            color: style(icon).backgroundColor })),
        colors: [style(one('#profile-panel')).backgroundColor, style(one('.profile-menu')).backgroundColor],
        emailColor: style(one('#active-account')).color, text: one('#profile-panel').innerText.split('\\n').filter(Boolean),
    };
}'''


def rgb(color):
    return 'rgb({}, {}, {})'.format(*(int(color[at:at + 2], 16) for at in (1, 3, 5)))


def near(one, other, by=1):
    return abs(one - other) <= by


def show(page, size, theme, language, text=1, email=None):
    page.set_viewport_size({'width': size[0], 'height': size[1]})
    page.evaluate('''([theme, language, text, email]) => {
        const change = (id, value) => { const select = document.getElementById(id);
            select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); };
        change('theme-picker', theme);
        change('settings-language', language);
        document.documentElement.style.fontSize = text === 1 ? '' : 15 * text + 'px';
        if (email) document.querySelector('#active-account').textContent = email;
    }''', [theme, language, text, email])
    expect(page.locator('html')).to_have_attribute('data-theme', theme)
    expect(page.locator('#switch-account')).to_have_text(LABELS[language][0])


def check_layout(page, theme, language, email):
    seen = page.evaluate(DESCRIBE)
    where = (page.viewport_size, theme, language)
    window, panel, photo, camera = seen['window'], seen['panel'], seen['photo'], seen['camera']
    top, panel_color, card, ink, danger = map(rgb, COLORS[theme])
    middle = window['width'] / 2

    # Only the sync button is left of the bar, at the top right.
    assert seen['brand'] == 0 and seen['bar'] == 'rgba(0, 0, 0, 0)', where
    assert 0 <= window['width'] - seen['cloud']['right'] <= 16 and seen['cloud']['top'] <= 16, (where, seen['cloud'])
    # Photo in the middle, the camera at its lower corner, the email under it.
    assert near(photo['left'] + photo['width'] / 2, middle) and near(photo['width'], photo['height']), (where, photo)
    assert camera['bottom'] >= photo['bottom'] and camera['top'] > photo['top'] + photo['height'] / 2, (where, camera)
    assert camera['right'] > photo['right'] if language == 'en' else camera['left'] < photo['left'], (where, camera)
    assert seen['email']['top'] >= photo['bottom'] and seen['email']['bottom'] <= panel['top'], where
    assert seen['email']['left'] >= 0 and seen['email']['right'] <= window['width'], where
    # The panel has round top corners and fills the page down to the bottom bar.
    assert panel['left'] == 0 and near(panel['width'], window['width']), (where, panel)
    assert panel['bottom'] >= seen['nav']['top'] - 1, (where, panel, seen['nav'])
    assert seen['radius'][0] == seen['radius'][1] != '0px' and seen['radius'][2] == '0px', (where, seen['radius'])
    # Three separate cards of one width; Lock app and Log out share the last one, with a thin line between them.
    cards, buttons = seen['cards'], seen['buttons']
    assert len(cards) == 3 and len(buttons) == 4, where
    for card_box in cards:
        assert near(card_box['left'] + card_box['width'] / 2, middle) and near(card_box['width'], cards[0]['width']), where
        assert card_box['color'] == card and card_box['radius'] != '0px', (where, card_box)
    assert all(after['top'] - before['bottom'] >= 10 for before, after in zip(cards, cards[1:])), where
    assert near(buttons[2]['bottom'], buttons[3]['top']) and buttons[3]['line'] == '1px', where
    assert buttons[2]['top'] >= cards[2]['top'] and buttons[3]['bottom'] <= cards[2]['bottom'] + 1, where
    for button in buttons:
        assert button['height'] >= 44 and button['needs'] <= button['width'] + 1, (where, button)
        before, after = (button['icon'], button['label']) if language == 'en' else (button['label'], button['icon'])
        assert before['right'] <= after['left'], (where, button)
    # Icons: the local files, all of one size, white in the dark theme, and Log out in light red.
    assert [icon['file'].rsplit('/', 1)[-1].rstrip('")') for icon in seen['icons']] == [
        f'icon-symbol-{name}.svg' for name in ['photo-camera', *ICONS]], (where, seen['icons'])
    assert {icon['size'] for icon in seen['icons']} == {'24px24px'}, (where, seen['icons'])
    assert [icon['color'] for icon in seen['icons']] == [ink] * 4 + [danger], (where, seen['icons'])
    assert [button['color'] for button in buttons] == [ink] * 3 + [danger], where
    assert seen['colors'] == [top, panel_color] and seen['emailColor'] == ink, (where, seen['colors'])
    # Nothing sticks out, and no text was added.
    assert window['content'] <= window['width'], (where, window)
    assert seen['text'] == [email, *LABELS[language]], (where, seen['text'])


def layouts(page, platform, email):
    for size in ((390, 844), (320, 568), (844, 390), (880, 900)):
        for theme in ('dark', 'light'):
            for language in ('en', 'ar'):
                show(page, size, theme, language)
                check_layout(page, theme, language, email)
                show(page, size, theme, language, text=2, email=LONG)
                check_layout(page, theme, language, LONG)
                show(page, size, theme, language, email=email)
    # In a wide window the cards are as wide as the content of the Settings page.
    show(page, (880, 900), 'dark', 'en')
    cards = page.locator('.profile-menu .profile-card').first.bounding_box()['width']
    page.locator('#profile-settings').click()
    settings = page.locator('#security-settings .settings-content').evaluate(
        'item => item.clientWidth + item.closest("dialog").offsetWidth - item.closest("dialog").clientWidth - 2')
    assert near(cards, settings), (platform, cards, settings)
    page.locator('#security-settings [data-close]').first.click()
    show(page, (390, 844), 'dark', 'en')
    # The bar is gone on this page only.
    page.locator('[data-tab=home]:visible').click()
    expect(page.locator('.compact-brand')).to_be_visible()
    page.locator('[data-tab=profile]:visible').click()
    expect(page.locator('.compact-brand')).to_be_hidden()


def keyboard_and_screen_reader(page):
    page.locator('#cloud').focus()
    reached = [page.evaluate('document.activeElement.id')]
    for _ in ORDER[1:]:
        page.keyboard.press('Tab')
        reached.append(page.evaluate('document.activeElement.id'))
        assert page.evaluate('getComputedStyle(document.activeElement).outlineStyle') == 'solid', reached
    assert reached == ORDER, reached
    for name in ('Cloud sync', 'Change photo', *LABELS['en']):
        expect(page.locator('main').get_by_role('button', name=name, exact=True)).to_have_count(1)
    page.locator('#profile-settings').focus()
    page.keyboard.press('Enter')
    expect(page.locator('#security-settings')).to_be_visible()
    page.keyboard.press('Escape')
    expect(page.locator('#security-settings')).to_be_hidden()


def buttons(page, url, email):
    def unlock():
        page.locator('#master').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]:visible').click()

    page.locator('#cloud').click()
    expect(page.locator('#sync')).to_be_visible()
    page.locator('#sync [data-close]').click()
    page.locator('#profile-edit-photo').click()
    expect(page.locator('#profile-image-sheet')).to_be_visible()
    page.locator('#profile-image-sheet [data-close]').click()
    page.locator('#avatar-upload').set_input_files(str(ROOT / 'web/icons/icon-512.png'))
    expect(page.locator('#profile-avatar img')).to_be_visible()
    check_layout(page, 'dark', 'en', email)
    page.locator('#profile-settings').click()
    expect(page.locator('#security-settings')).to_be_visible()
    page.locator('#security-settings [data-close]').first.click()
    page.locator('#profile-lock').click()
    expect(page.locator('#locked')).to_be_visible()
    unlock()
    # Switch account signs nobody out. accounts.py checks what it opens.
    page.locator('#switch-account').click()
    expect(page.locator('#accounts-title')).to_have_text(LABELS['en'][0])
    page.locator('#accounts-back').click()
    expect(page.locator('#active-account')).to_have_text(email)
    page.locator('#profile-logout').click()
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    page.goto(url)
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    expect(page.locator('#sign-in-back')).to_be_hidden()


def pictures(page, platform):
    folder = os.getenv('HIRZ_UI_SCREENSHOTS')
    if not folder:
        return
    Path(folder).mkdir(parents=True, exist_ok=True)
    for name, size in (('phone', (390, 844)), ('desktop', (880, 900))):
        for theme in ('dark', 'light'):
            show(page, size, theme, 'en')
            page.screenshot(path=str(Path(folder) / f'profile-{platform}-{name}-{theme}.png'))
    show(page, (390, 844), 'dark', 'en')


def run(browser, url, platform):
    email = f'profile-{uuid.uuid4().hex[:8]}@example.test'
    errors, addresses = [], set()
    with browser.new_context(viewport={'width': 390, 'height': 844}) as context:
        context.add_init_script(PLATFORMS[platform])
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('request', lambda request: addresses.add(request.url))
        register(page, url, email)
        choose_new(page)
        page.locator('#master').fill(MASTER)
        page.locator('#master-confirm').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]:visible').click()
        expect(page.locator('#active-account')).to_have_text(email)
        layouts(page, platform, email)
        keyboard_and_screen_reader(page)
        pictures(page, platform)
        buttons(page, url, email)
    icons = [address for address in addresses if 'icon-symbol-' in address]
    # The Profile page, the account pages and the Password & recovery row of Settings.
    assert len(icons) == 5 + 4 + 1 and all(address.startswith(url) for address in icons), icons
    outside = [address for address in addresses if not address.startswith(('http://127.0.0.1:', 'data:', 'blob:'))]
    assert not outside, outside
    assert not errors, errors
    print(f'Profile page on {platform}: passed', flush=True)


with serve('dist-emulator') as address, sync_playwright() as runner:
    chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
    for name in PLATFORMS:
        run(chromium, address, name)
    chromium.close()
