"""Run after npm run build: python3 web/tests/settings-ui.py (Playwright + Chromium)."""
import json
import os
import sys
import uuid
from urllib.request import Request, urlopen
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import expect, sync_playwright

from android_store import STORE

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'


def settings(page):
    if page.locator('#security-settings').evaluate('(d) => d.open'):
        return
    if not page.locator('#profile-settings').is_visible():
        page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    expect(page.locator('#security-settings')).to_be_visible()


def close_settings(page):
    page.locator('#security-settings [data-close]').click()
    expect(page.locator('[data-tab=profile]:visible')).to_have_attribute('aria-current', 'page')


# Every window dims the page behind it with the same black, without blur.
BACKDROP = "(d) => { const s = getComputedStyle(d, '::backdrop'); return [s.backgroundColor, s.backdropFilter]; }"
PAGES = {'open-authenticator': 'authenticator-settings', 'open-password-recovery': 'password-recovery'}
CARDS = [
    [('fill-settings', 'forms')],
    [('settings-language', 'language'), ('theme-picker', 'device-desktop')],
    [('open-authenticator', 'square-key')],
    [('open-password-recovery', 'symbol-password'), ('mfa-switch', 'shield-lock'), ('biometric-switch', 'fingerprint')],
    [('autolock-minutes', 'clock'), ('lock-on-hide', 'lock')],
    [('allow-screenshots', 'screenshot'), ('hide-identifiers', 'users')],
    [('site-icons', 'photo')],
    [('clipboard-seconds', 'clipboard'), ('clear-clipboard-btn', 'clipboard-x')],
    [('settings-import', 'download'), ('settings-export', 'upload'), ('device-backup-switch', 'folder')],
    [('rename-vault', 'edit'), ('settings-sign-out', 'logout'), ('settings-delete', 'trash')],
]
PAGE_ROWS = {
    'authenticator-settings': [('authenticator-switch', 'square-key'), ('totp-verification', 'device-mobile')],
    'password-recovery': [('change-master', 'key'), ('reset-recovery', 'refresh')],
}


def check_cards(page, dialog, cards):
    """Rows keep their order and icon, and every card clips them with one divider and no gaps."""
    found = page.locator(f'#{dialog}').evaluate("""dialog => {
        const visible = item => item.getClientRects().length > 0;
        return [...dialog.querySelectorAll('.setting-group')].filter(visible).map(card => {
            const style = getComputedStyle(card);
            const edge = card.getBoundingClientRect();
            const items = [...card.children].filter(visible);
            return {
                clips: style.overflow === 'hidden' && parseFloat(style.borderRadius) >= 12,
                rows: items.filter(item => item.matches('label, button, .split-setting')).map(item => {
                    const icon = item.querySelector('.icon');
                    const mask = getComputedStyle(icon).maskImage;
                    return { id: item.id || item.querySelector('input, select').id, width: icon.offsetWidth,
                        height: icon.offsetHeight, icon: mask.match(/icon-(?:tabler-)?([a-z-]+)[.]svg/)?.[1] };
                }),
                // Icon first, arrow or switch last, in the reading direction of the page.
                aligned: items.filter(item => item.matches('label, button, .split-setting')).every(item => {
                    const row = item.getBoundingClientRect();
                    const icon = item.querySelector('.icon').getBoundingClientRect();
                    const rtl = document.documentElement.dir === 'rtl';
                    return getComputedStyle(item).direction === (rtl ? 'rtl' : 'ltr')
                        && Math.abs((rtl ? row.right - icon.right : icon.left - row.left) - 15) < 1;
                }),
                flat: items.every((item, index) => {
                    const row = getComputedStyle(item);
                    const box = item.getBoundingClientRect();
                    const above = index ? items[index - 1].getBoundingClientRect().bottom : edge.top + card.clientTop;
                    return row.borderTopWidth === (index ? '1px' : '0px') && row.borderBottomWidth === '0px'
                        && row.borderLeftWidth === '0px' && row.borderRadius === '0px' && Math.abs(box.top - above) < 0.6
                        && box.left >= edge.left && box.right <= edge.right;
                }),
            };
        });
    }""")
    assert [[row['id'] for row in card['rows']] for card in found] == [[row for row, _ in card] for card in cards], found
    for card, expected in zip(found, cards):
        assert card['clips'] and card['flat'] and card['aligned'], card
        for row, (_, icon) in zip(card['rows'], expected):
            assert row['icon'] == icon and row['width'] == row['height'] == 24, row


def settings_layout(page, android):
    icons = page.locator(', '.join(f'#{d} .setting-group .icon' for d in ('security-settings', *PAGES.values()))).evaluate_all(
        'items => items.map(item => getComputedStyle(item).maskImage)')
    # No icon stands for two options. Authenticator has the same icon in Settings and on its own page.
    assert len(icons) == len(set(icons)) + 1 == 26, icons
    # Every full page starts with the same back button. The import pages have a drawing in place of the title bar.
    assert page.locator('.import-page').evaluate_all('''pages => pages.length === 2 && pages.every(page =>
        page.querySelector('.dialog-content').firstElementChild.matches('.import-back[data-close][data-i18n-label="action.back"]'))''')
    assert page.locator('.feature-settings-dialog:not(.import-page, .import-wide)').evaluate_all('''pages => pages.length > 5 && pages.every(page => {
        const first = page.querySelector('.settings-title').firstElementChild;
        return first.matches('.close[data-close][data-i18n-label="action.back"]') && first.textContent === '‹';
    })''')
    cards = CARDS if android else CARDS[1:]  # Autofill exists only on Android.
    top = 'document.querySelector("#security-settings").scrollTop'
    for theme in ('light', 'dark'):
        page.locator('#theme-picker').select_option(theme)
        for language in ('ar', 'en'):
            page.locator('#settings-language').select_option(language)
            expect(page.locator('html')).to_have_attribute('dir', 'rtl' if language == 'ar' else 'ltr')
            for width, height in ((360, 640), (390, 844), (880, 800)):
                page.set_viewport_size({'width': width, 'height': height})
                check_cards(page, 'security-settings', cards)
                assert page.locator('#security-settings').evaluate('d => d.scrollWidth <= d.clientWidth')
                for row, dialog in PAGES.items():
                    page.locator(f'#{row}').scroll_into_view_if_needed()
                    place = page.evaluate(top)
                    page.locator(f'#{row}').click()
                    expect(page.locator(f'#{dialog}')).to_be_visible()
                    expect(page.locator(f'#{dialog} h2')).to_have_text(page.locator(f'#{row} [data-i18n]').first.text_content())
                    check_cards(page, dialog, [PAGE_ROWS[dialog]])
                    if android:
                        page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
                    else:
                        page.locator(f'#{dialog} [data-close]').click()
                    expect(page.locator(f'#{dialog}')).to_be_hidden()
                    expect(page.locator('#security-settings')).to_be_visible()
                    expect(page.locator(f'#{row}')).to_be_focused()
                    assert page.evaluate(top) == place, (row, place)
    page.locator('#theme-picker').select_option('system')
    page.set_viewport_size({'width': 390, 'height': 844})


MENU_ICONS = {'password': 'empty-password', 'note': 'empty-note', 'card': 'empty-card', 'contact': 'new-contact', 'document': 'new-document'}


def still(page):
    page.wait_for_function('document.getAnimations().every(item => item.playState === "finished")')


def sheet_motion(page):
    """The menu sinks and fades while the document types rise in its place, open from the first moment."""
    page.locator('#add:visible, #empty-add:visible').click()
    still(page)
    state = page.evaluate("""() => {
        document.querySelector('.sheet-action[data-create-item=document]').click();
        const [menu, types] = ['#create-item', '#choose-document'].map(name => document.querySelector(name));
        const seen = () => [menu, types].map(item => { const style = getComputedStyle(item);
            return [style.display, Number(style.opacity), parseFloat(style.translate.split(' ')[1] ?? 0), getComputedStyle(item, '::backdrop').opacity]; });
        const open = [menu.open, types.open];
        seen();
        for (const item of document.getAnimations()) { item.pause(); item.currentTime = 100; }
        const middle = seen();
        for (const item of document.getAnimations()) item.finish();
        return { open, middle };
    }""")
    assert state['open'] == [False, True], state
    (menu, types) = state['middle']
    assert menu[0] == types[0] == 'block' and 0 < menu[1] < 1 and 0 < types[1] < 1 and menu[2] > 0 and types[2] > 0, state
    assert [menu[3], types[3]] == ['0', '1'], state  # The page is dimmed once, not twice.
    expect(page.locator('#create-item')).to_be_hidden()
    page.locator('#choose-document [data-close]').click()
    expect(page.locator('#choose-document')).to_be_hidden()
    page.emulate_media(reduced_motion='reduce')
    page.locator('#add:visible, #empty-add:visible').click()
    assert page.evaluate('document.getAnimations().filter(item => item.transitionProperty).length') == 0
    page.locator('#create-item [data-close]').click()
    page.emulate_media(reduced_motion='no-preference')


# Background, line, icons and labels, and the selected tab of the bottom bar.
BAR = {'dark': ['rgb(16, 16, 18)', 'rgb(43, 43, 46)', 'rgb(162, 162, 170)', 'rgb(255, 255, 255)'],
       'light': ['rgb(255, 255, 255)', 'rgb(227, 233, 239)', 'rgb(94, 109, 123)', 'rgb(18, 87, 153)']}
SYSTEM_BARS = {'dark': '#000000', 'light': '#ffffff'}


def bar_follows_theme(page, android):
    """The bottom bar and the bars of the phone change in the same moment as the theme."""
    look = """() => {
        const style = item => getComputedStyle(item), bar = document.querySelector('.bottom-bar');
        return { theme: document.documentElement.dataset.theme, scheme: style(bar).colorScheme,
            bar: [style(bar).backgroundColor, style(bar).borderTopColor, style(bar.querySelector('[data-tab=tools] .icon')).backgroundColor,
                style(bar.querySelector('[aria-current=page] .icon')).backgroundColor],
            labels: [...bar.querySelectorAll('button')].map(tab => [tab.hasAttribute('aria-current'), style(tab.lastElementChild).color]),
            meta: document.querySelector('meta[name=theme-color]').content };
    }"""

    def check(seen, theme):
        assert seen['theme'] == seen['scheme'] == theme and seen['bar'] == BAR[theme], (theme, seen)
        assert all(color == BAR[theme][3 if selected else 2] for selected, color in seen['labels']), (theme, seen)
        assert seen['meta'] == SYSTEM_BARS[theme], (theme, seen)
        if android:  # The call to Android leaves the page a moment later.
            page.wait_for_function('color => window.systemBars.at(-1) === color', arg=SYSTEM_BARS[theme])

    page.locator('[data-tab=home]:visible').click()
    for theme in ('dark', 'light', 'dark', 'light'):
        # Read in the same step as the switch: no reload and no waiting.
        check(page.evaluate(f'''theme => {{ const select = document.querySelector('#theme-picker');
            ({SELECT})(select, theme); return ({look})(); }}''', theme), theme)
    page.locator('#theme-picker').evaluate(SELECT, 'system')
    for theme in ('dark', 'light', 'dark', 'light'):
        page.emulate_media(color_scheme=theme)
        expect(page.locator('html')).to_have_attribute('data-theme', theme)
        check(page.evaluate(look), theme)
    if android:  # Android reports the change even when its WebView does not.
        for theme in ('dark', 'light'):
            page.evaluate('dark => window.deviceEvents.nightModeChanged({ dark })', theme == 'dark')
            check(page.evaluate(look), theme)


def menu_and_bar(page):
    """Create new and the bottom bar have the same shape in every theme, language and size."""
    mask = "getComputedStyle(item).maskImage.match(/icon-([a-z-]+)[.]svg/)?.[1]"
    before = page.evaluate("[document.documentElement.dataset.theme, document.documentElement.lang]")
    for theme in ('light', 'dark'):
        page.locator('#theme-picker').evaluate(SELECT, theme)
        for language in ('ar', 'en'):
            page.locator('#settings-language').evaluate(SELECT, language)
            rtl = language == 'ar'
            expect(page.locator('html')).to_have_attribute('dir', 'rtl' if rtl else 'ltr')
            for width, height in ((360, 640), (390, 844), (880, 800)):
                page.set_viewport_size({'width': width, 'height': height})
                for name in ('home', 'profile'):
                    page.locator(f'[data-tab={name}]:visible').click()
                    bar = page.locator('.workspace-nav button').evaluate_all("""tabs => tabs.map(tab => {
                        const [icon, label] = tab.children;
                        const image = icon.getBoundingClientRect(), text = label.getBoundingClientRect();
                        return { tab: tab.dataset.tab, icon: getComputedStyle(icon).maskImage.match(/icon-([a-z-]+)[.]svg/)?.[1],
                            open: tab.hasAttribute('aria-current'), color: getComputedStyle(tab).color,
                            ring: icon.id && [getComputedStyle(icon).borderTopColor, getComputedStyle(icon).borderTopWidth],
                            size: [image.width, image.height], top: image.top, base: text.bottom,
                            tall: tab.getBoundingClientRect().height, left: image.left };
                    })""")
                    assert [item['tab'] for item in bar] == ['home', 'browse', 'tools', 'profile']
                    assert [item['icon'] for item in bar[:3]] == ['nav-home', 'nav-browse', 'nav-tools'], bar
                    assert all(item['size'] == [28, 28] and item['tall'] >= 44 for item in bar), bar
                    assert len({item['top'] for item in bar}) == len({item['base'] for item in bar}) == 1, bar
                    assert [item['open'] for item in bar] == [item['tab'] == name for item in bar], bar
                    ink, selected = BAR[theme][2:]
                    assert all(item['color'] == (selected if item['open'] else ink) for item in bar), bar
                    assert bar[3]['ring'][1] == '0px', bar  # No ring.
                    assert (bar[0]['left'] > bar[3]['left']) == rtl
                page.locator('[data-tab=home]:visible').click()
                page.locator('#add:visible, #empty-add:visible').click()
                still(page)
                sheet = page.locator('#create-item').evaluate("""(sheet) => {
                    const box = item => { const { left, right, top, bottom, width, height } = item.getBoundingClientRect();
                        return { left, right, top, bottom, width, height }; };
                    const style = getComputedStyle(sheet), close = sheet.querySelector('.close');
                    return { sheet: box(sheet), page: [innerWidth, innerHeight], corners: [style.borderTopLeftRadius, style.borderBottomLeftRadius],
                        close: box(close), round: getComputedStyle(close).borderRadius, title: box(sheet.querySelector('h2')),
                        rows: [...sheet.querySelectorAll('[data-create-item]')].map(row => {
                            const line = getComputedStyle(row), item = row.querySelector('.icon');
                            return { kind: row.dataset.createItem, box: box(row), tile: box(row.firstElementChild), name: box(row.children[1]),
                                more: Boolean(row.querySelector('.sheet-more')), icon: MASK, line: line.borderTopWidth };
                        }) };
                }""".replace('MASK', mask))
                assert [(row['kind'], row['icon']) for row in sheet['rows']] == [(kind, icon) for kind, icon in MENU_ICONS.items()], sheet
                assert sheet['corners'] == ['17px', '0px'] and sheet['round'] == '50%', sheet
                assert abs(sheet['sheet']['bottom'] - sheet['page'][1]) < 1 and sheet['sheet']['width'] <= sheet['page'][0], sheet
                assert min(sheet['close']['width'], sheet['close']['height']) >= 44 and (sheet['close']['left'] < sheet['title']['left']) == rtl, sheet
                for index, row in enumerate(sheet['rows']):
                    start = row['box']['right'] - row['name']['right'] if rtl else row['name']['left'] - row['box']['left']
                    assert 49 <= row['box']['height'] <= 51 and row['tile']['width'] == row['tile']['height'] == 25, row
                    assert (row['line'] != '0px') == bool(index) and row['more'] == (row['kind'] == 'document'), row
                    assert abs(start - 54) < 1, row
                page.locator('#create-item [data-close]').click()
                expect(page.locator('#create-item')).to_be_hidden()
    page.locator('#theme-picker').evaluate(SELECT, before[0])
    page.locator('#settings-language').evaluate(SELECT, before[1])
    page.set_viewport_size({'width': 390, 'height': 844})


SELECT = "(select, value) => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }"


def session_sheet(page, *, account):
    """Sign out and Delete share one sheet; it only hands off to the existing flows."""
    sheet = page.locator('#session-sheet')
    submit = page.locator('#session-sheet-submit')
    vault = sheet.locator('[value=vault]')
    other = sheet.locator('[value=account]')
    pills = []
    for trigger, title, labels in [
        ('settings-sign-out', 'Sign out', ('Sign out of vault', 'Sign out of account')),
        ('settings-delete', 'Delete', ('Delete vault', 'Delete account')),
    ]:
        row = page.locator(f'#{trigger}')
        expect(row).to_have_text(title, use_inner_text=True)
        row.click()
        expect(sheet.locator('h2')).to_have_text(title)
        expect(sheet.locator('p')).to_have_count(0)
        expect(vault).to_be_checked()
        expect(vault).to_be_focused()
        expect(submit).to_have_text(labels[0])
        # Two buttons over the full width, Cancel below. Only the button that deletes is red, never the switch.
        assert sheet.evaluate('''sheet => {
            const [first, second] = [...sheet.querySelectorAll('.session-sheet-actions button')].map(item => item.getBoundingClientRect());
            const track = sheet.querySelector('.segmented').getBoundingClientRect();
            return first.bottom < second.top && [first, second].every(item => Math.abs(item.width - track.width) < 1);
        }'''), title
        expect(submit).to_have_class('danger' if trigger == 'settings-delete' else 'main-button')
        look = """sheet => [getComputedStyle(sheet.querySelector('.segmented'), '::before').backgroundColor,
            getComputedStyle(sheet.querySelector('.segmented label')).color]"""
        pills.append(sheet.evaluate(look))
        assert pills[0] == pills[-1], pills
        if account:
            for direction, forward, back in [('ltr', 'ArrowRight', 'ArrowLeft'), ('rtl', 'ArrowLeft', 'ArrowRight')]:
                page.evaluate('(dir) => { document.documentElement.dir = dir; }', direction)
                page.keyboard.press(forward)
                expect(other).to_be_checked()
                expect(submit).to_have_text(labels[1])
                # The pill must settle exactly over the selected segment.
                page.wait_for_function('''() => {
                    const track = document.querySelector('.segmented');
                    const pill = getComputedStyle(track, '::before');
                    const shift = new DOMMatrix(pill.transform).m41;
                    const sign = document.documentElement.dir === 'rtl' ? -1 : 1;
                    return Math.abs(shift - sign * parseFloat(pill.width)) < 1;
                }''')
                page.keyboard.press(back)
                expect(vault).to_be_checked()
                expect(submit).to_have_text(labels[0])
            page.evaluate("document.documentElement.dir = 'ltr'")
        else:
            expect(other).to_be_disabled()
        page.keyboard.press('Escape')
        expect(sheet).to_be_hidden()
        row.click()
        page.mouse.click(5, 5)
        expect(sheet).to_be_hidden()
        expect(page.locator('#security-settings')).to_be_visible()
    page.locator('#settings-delete').click()
    page.keyboard.press('Enter')
    expect(sheet).to_be_hidden()
    expect(page.locator('#delete-vault-dialog [name=confirm]')).not_to_be_checked()
    page.locator('#delete-vault-dialog [data-close]').click()
    if account:
        page.locator('#settings-delete').click()
        other.check()
        submit.click()
        expect(page.locator('#delete-account-form [name=confirm]')).not_to_be_checked()
        page.locator('#delete-account-dialog [data-close]').click()
    expect(page.locator('#security-settings')).to_be_visible()


def browse_cards(page):
    """Browse keeps its two columns of cards and its badges in every theme, language and size."""
    look = """() => { const box = node => node.getBoundingClientRect(), style = node => getComputedStyle(node);
        const panel = document.querySelector('#browse-panel');
        const title = document.querySelector('#workspace-heading');
        return { title: Math.round(box(title).x - box(panel.firstChild).x), columns: style(panel).gridTemplateColumns.split(' ').length, sheet: style(panel).backgroundColor,
            cards: [...panel.children].map(card => { const badge = card.children[0], name = card.children[1], glyph = badge.firstChild;
                return { color: style(card).backgroundColor, plain: style(card).borderWidth === '0px' && style(card).boxShadow === 'none',
                    parts: card.children.length, badge: style(badge).backgroundColor, glyph: style(glyph).backgroundColor,
                    icon: style(glyph).maskImage.match(/icon-category-(\\w+)/)?.[1],
                    left: Math.round(box(badge).x - box(card).x), top: Math.round(box(badge).y - box(card).y),
                    aligned: Math.abs(box(name).x - box(badge).x) <= 1 && box(name).y >= box(badge).bottom,
                    square: Math.abs(box(badge).width - box(badge).height) <= 1,
                    whole: card.scrollWidth <= card.clientWidth + 1 && card.scrollHeight <= card.clientHeight + 1 }; }) }; }"""
    before = page.evaluate("[document.documentElement.dataset.theme, document.documentElement.lang]")
    size = page.viewport_size
    page.locator('[data-tab=browse]:visible').click()
    teal, lime, white = 'rgb(18, 214, 197)', 'rgb(214, 245, 74)', 'rgb(245, 245, 245)'
    for theme, sheet, card in [('dark', 'rgb(27, 27, 29)', 'rgb(45, 45, 47)'), ('light', 'rgb(243, 246, 249)', 'rgb(255, 255, 255)')]:
        page.locator('#theme-picker').evaluate(SELECT, theme)
        for language in ('ar', 'en'):
            page.locator('#settings-language').evaluate(SELECT, language)
            for width, height in [(360, 627), (390, 844), (880, 780)]:
                page.set_viewport_size({'width': width, 'height': height})
                expect(page.locator('#browse-panel')).to_have_css('background-color', sheet)
                seen = page.evaluate(look)
                where = (theme, language, width, seen)
                assert seen['title'] == 0 and seen['columns'] == 2 and [item['badge'] for item in seen['cards']] == [teal] * 2 + [lime] * 4 + [white] * 3, where
                assert [item['icon'] for item in seen['cards']] == ['password', 'passkey', 'note', 'card', 'contact', 'document', 'shared', 'folder', 'trash'], where
                for item in seen['cards']:
                    assert item['color'] == card and item['glyph'] == 'rgb(17, 17, 17)' and item['parts'] == 2, where
                    assert item['plain'] and item['aligned'] and item['square'] and item['whole'], where
                    assert abs(item['left'] - item['top']) <= 1, where
    page.locator('#theme-picker').evaluate(SELECT, before[0])
    page.locator('#settings-language').evaluate(SELECT, before[1])
    page.set_viewport_size(size)


def run(browser, url, android=False):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, accept_downloads=True)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    if android:
        page.add_init_script('''window.androidBridge = {};
            window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
                ['autofillStatus','setCaptureAllowed','setSystemBarColor','autofillPending','clearClipboard','removeListener']
                .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
                nativeCallback: (plugin, method, options, callback) => {
                    if (method === 'addListener') (window.deviceEvents ??= {})[options.eventName] = callback;
                    return 'fixture-listener';
                },
                nativePromise: async (plugin, method, options) => {
                    if (method === 'setSystemBarColor') (window.systemBars ??= []).push(options.color);
                    return {supported:true,enabled:true,changes:[]};
                } };''' + STORE)
    page.goto(url)
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)

    for size in [(390, 844), (360, 640), (412, 915), (880, 800)]:
        page.set_viewport_size({'width': size[0], 'height': size[1]})
        for tab, count in [('browse', 9), ('tools', 5)]:
            page.locator(f'[data-tab={tab}]:visible').click()
            expect(page.locator('.app-bar')).to_be_hidden()
            expect(page.locator('#vault-header-bar')).to_be_hidden()
            expect(page.locator('#shared-empty-import')).to_be_hidden()
            expect(page.locator('#workspace-heading')).to_have_text(tab.title())
            expect(page.locator('#workspace-heading')).to_have_css('color', 'rgb(27, 42, 55)')
            expect(page.locator('#main')).to_have_css('background-color', 'rgb(255, 255, 255)')
            expect(page.locator(f'#{tab}-panel button')).to_have_count(count)
            screenshots = os.getenv('HIRZ_UI_SCREENSHOTS')
            if screenshots and size == (390, 844) and not android:
                Path(screenshots).mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(Path(screenshots) / f'{tab}.png'))
            if tab == 'browse':
                panel = page.locator('#browse-panel')
                expect(panel).to_have_css('background-color', 'rgb(243, 246, 249)')
                bounds = panel.bounding_box()
                nav_bounds = page.locator('#sidebar').bounding_box()
                assert bounds['x'] == 0 and bounds['width'] == size[0], (size, bounds)
                assert abs(bounds['y'] + bounds['height'] - nav_bounds['y']) <= 1, (size, bounds, nav_bounds)
                for card in page.locator('#browse-panel button').all():
                    expect(card).to_have_css('background-color', 'rgb(255, 255, 255)')
                    expect(card).to_have_css('color', 'rgb(27, 42, 55)')
                assert panel.evaluate('(p) => getComputedStyle(p).gridTemplateColumns.split(" ").length') == 2
                trash = page.locator('#browse-panel button').last
                box = trash.bounding_box()
                nav = page.locator('#sidebar').bounding_box()
                assert box['y'] + box['height'] <= nav['y'], (size, box, nav)
    browse_cards(page)
    bar_follows_theme(page, android)
    menu_and_bar(page)
    page.locator('[data-tab=home]:visible').click()
    sheet_motion(page)
    page.set_viewport_size({'width': 390, 'height': 844})
    page.locator('[data-tab=profile]:visible').click()
    assert page.locator('.profile-menu button').all_inner_texts() == ['Switch account', 'Settings', 'Lock app', 'Log out']
    expect(page.locator('#profile-avatar')).to_be_visible()
    expect(page.locator('#active-account')).to_be_visible()
    expect(page.locator('.app-bar button').filter(visible=True)).to_have_count(1)
    expect(page.locator('.app-bar button').filter(visible=True)).to_have_attribute('id', 'cloud')
    expect(page.locator('.app-bar select')).to_have_count(0)
    expect(page.locator('#profile-logout')).to_be_disabled()  # No signed-in account in a local vault.
    page.locator('#cloud').click()
    expect(page.locator('#sync')).to_be_visible()
    page.locator('#sync [data-close]').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#locked')).to_be_visible()
    page.locator('#master').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
    settings(page)
    expect(page.locator('#settings-language')).to_have_count(1)
    settings_layout(page, android)
    group = page.locator('#settings-import').locator('..')
    assert group.locator('button').all_inner_texts() == ['Import', 'Export', 'Automatic device backup']
    # Without an account there is no sign-in to protect.
    expect(page.locator('#mfa-switch')).to_be_disabled()
    expect(page.locator('#mfa-switch')).not_to_be_checked()
    session_sheet(page, account=False)
    for trigger, dialog in [('rename-vault', 'rename-vault-dialog'),
                            ('settings-sign-out', 'session-sheet'), ('settings-delete', 'session-sheet'),
                            ('fill-settings', 'autofill-settings'),
                            *PAGES.items(),
                            ('settings-import', 'import-data')]:
        if not page.locator(f'#{trigger}').is_visible():
            continue
        for system_back in ([False, True] if android else [False]):
            page.locator(f'#{trigger}').click()
            expect(page.locator(f'#{dialog}')).to_be_visible()
            assert page.locator(f'#{dialog}').evaluate(BACKDROP) == ['rgba(0, 0, 0, 0.667)', 'none']
            if system_back:
                # A native back event must work even when no control has focus.
                page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
            else:
                page.locator(f'#{dialog} [data-close]').first.click()
            expect(page.locator(f'#{dialog}')).to_be_hidden()
            assert page.locator('#security-settings').evaluate('(d) => d.open')
            assert page.locator('#security-settings').evaluate('(d) => d.matches(":modal")')
    # Each row of Password & recovery opens its own dialog and comes back to that page, then to Settings.
    page.locator('#open-password-recovery').click()
    for trigger, dialog in [('change-master', 'change-master-dialog'), ('reset-recovery', 'recovery-reset-dialog')]:
        for system_back in ([False, True] if android else [False]):
            page.locator(f'#{trigger}').click()
            expect(page.locator(f'#{dialog}')).to_be_visible()
            assert page.locator(f'#{dialog}').evaluate(BACKDROP) == ['rgba(0, 0, 0, 0.667)', 'none']
            if system_back:
                page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
            else:
                page.locator(f'#{dialog} [data-close]').first.click()
            expect(page.locator(f'#{dialog}')).to_be_hidden()
            assert page.locator('#password-recovery').evaluate('(d) => d.open && d.matches(":modal")')
    page.locator('#password-recovery [data-close]').click()
    expect(page.locator('#password-recovery')).to_be_hidden()
    assert page.locator('#security-settings').evaluate('(d) => d.open && d.matches(":modal")')
    if android:
        page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
        expect(page.locator('#security-settings')).to_be_hidden()
        expect(page.locator('[data-tab=profile]:visible')).to_have_attribute('aria-current', 'page')
        page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
        expect(page.locator('[data-tab=home]:visible')).to_have_attribute('aria-current', 'page')
        assert not errors, errors
        context.close()
        return

    # Import real plaintext files, then round-trip an authenticated encrypted backup.
    for name, data in [('chrome.csv', b'name,url,username,password\nChrome fixture,https://example.test,user,secret\n'),
                       ('bitwarden.json', json.dumps({'encrypted':False, 'items':[{'type':1,'name':'Bitwarden fixture','login':{'username':'user','password':'secret'}}]}).encode())]:
        page.locator('#settings-import').click()
        page.locator('#import-passwords-file').set_input_files({'name':name,'mimeType':'text/plain','buffer':data})
        expect(page.locator('#import-preview')).to_be_visible()
        page.locator('#import-confirm-btn').click()
        expect(page.locator('#import-passwords-dialog')).to_be_hidden()
        assert page.locator('#security-settings').evaluate('(d) => d.open')
    with page.expect_download() as download:
        page.locator('#settings-export').click()
    snapshot = download.value.path().read_bytes()
    assert b'Chrome fixture' not in snapshot
    page.locator('#settings-import').click()
    page.locator('#import-passwords-file').set_input_files({'name':'backup.json','mimeType':'application/json','buffer':snapshot})
    expect(page.locator('#import-backup-password')).to_be_visible()
    expect(page.locator('#import-format-field')).to_be_hidden()
    page.locator('#import-backup-password').fill('wrong password')
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-form .form-message')).not_to_have_text('')
    expect(page.locator('#import-passwords-dialog')).to_be_visible()
    page.locator('#import-backup-password').fill(MASTER)
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-dialog')).to_be_hidden(timeout=20000)
    close_settings(page)
    page.locator('[data-tab=home]:visible').click()
    expect(page.locator('#records')).to_contain_text('Chrome fixture')
    expect(page.locator('#records')).to_contain_text('Bitwarden fixture')
    settings(page)
    page.locator('#settings-sign-out').click()
    page.locator('#session-sheet-submit').click()
    expect(page.locator('#unlocked')).to_be_hidden()
    expect(page.locator('#forget-vault-dialog')).to_be_visible()
    page.locator('#forget-vault-dialog [data-close]').first.click()
    expect(page.locator('#locked')).to_be_visible()
    assert not errors, errors
    context.close()


def account_actions(browser, url):
    email = f'profile-{uuid.uuid4().hex[:8]}@example.test'
    password = 'Account fixture password for Hirz'
    with browser.new_context(viewport={'width': 390, 'height': 844}) as context:
        page = context.new_page()
        page.goto(url + 'auth.html')
        form = page.locator('#email-sign-in')
        form.locator('[name=email]').fill(email)
        form.locator('[name=password]').fill(password)
        form.get_by_role('button', name='Create sync account').click()
        expect(page.locator('#auth-error')).to_contain_text('verification link', timeout=20000)
        with urlopen('http://127.0.0.1:9099/emulator/v1/projects/demo-password-vault/oobCodes', timeout=10) as response:
            codes = json.load(response)['oobCodes']
        link = next(code['oobLink'] for code in codes if code['email'] == email)
        with urlopen(link, timeout=10) as response:
            assert response.status == 200
        request = Request(
            f'http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}',
            json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
            headers={'Authorization':'Bearer owner','Content-Type':'application/json'}, method='PATCH')
        with urlopen(request, timeout=10) as response:
            assert response.status == 200

        def sign_in():
            form.locator('[name=email]').fill(email)
            form.locator('[name=password]').fill(password)
            form.get_by_role('button', name='Sign in', exact=True).click()
            expect(page).to_have_url(url, timeout=20000)

        sign_in()
        page.locator('#accounts-open').click()
        page.locator('#lock-cloud').click()
        page.locator('#sync [data-close]').click()
        page.locator('#choose-new').click()
        page.locator('#master').fill(MASTER)
        page.locator('#master-confirm').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]:visible').click()
        expect(page.locator('#active-account')).to_have_text(email)
        assert page.locator('.profile-menu button').all_inner_texts() == ['Switch account', 'Settings', 'Lock app', 'Log out']
        expect(page.locator('.app-bar button').filter(visible=True)).to_have_count(1)
        screenshots = os.getenv('HIRZ_UI_SCREENSHOTS')
        if screenshots:
            Path(screenshots).mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(Path(screenshots) / 'profile.png'))
        page.locator('#cloud').click()
        expect(page.locator('#sync')).to_be_visible()
        page.locator('#sync [data-close]').click()
        page.locator('#profile-settings').click()
        expect(page.locator('#security-settings')).to_be_visible()
        expect(page.locator('#settings-language')).to_have_count(1)
        session_sheet(page, account=True)
        close_settings(page)
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#profile-lock').click()
        expect(page.locator('#locked')).to_be_visible()
        page.locator('#master').fill(MASTER)
        page.locator('#unlock-submit').click()
        expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
        page.locator('[data-tab=profile]:visible').click()
        page.locator('#switch-account').click()
        expect(page.locator('#accounts-list')).to_have_text(email[0].upper() + email)
        page.locator('#accounts-back').click()
        settings(page)
        page.locator('#settings-sign-out').click()
        page.locator('#session-sheet [value=account]').check()
        page.locator('#session-sheet-submit').click()
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        page.goto(url)
        expect(page).to_have_url(url + 'auth.html', timeout=20000)
        expect(page.locator('#sign-in-back')).to_be_hidden()
    print('Profile: authenticated Switch account, Settings, Lock app, Log out and cloud button passed')


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


accounts_only = '--accounts' in sys.argv
with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=ROOT / ('dist-emulator' if accounts_only else 'dist'))) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as runner:
            browser = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM', '/usr/bin/chromium'))
            url = f'http://127.0.0.1:{server.server_port}/'
            if accounts_only:
                account_actions(browser, url)
            else:
                run(browser, url)
                run(browser, url, android=True)
                print('Settings imports, nested navigation, Android back events and overview layouts passed')
            browser.close()
    finally:
        server.shutdown()
