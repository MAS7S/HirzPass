"""Every page, menu and dialog follows the theme, in the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`: python3 web/tests/theme-pages.py [web] [android] [windows]
"""
import os
import sys
import uuid
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from accounts import PLATFORMS
from extension_browser import MASTER, choose_new, no_vault_here, register, serve

SECTIONS = ['Passwords', 'Passkeys', 'Secure Notes', 'Credit Cards', 'Contact Info', 'Documents', 'Shared Items', 'Folders', 'Trash']
ITEMS = {'password': {'username': 'user@example.test', 'password': 'Example-pass-4821', 'url': 'example.test'},
         'note': {'notes': 'A test note'}, 'card': {'cardholder': 'Test Person', 'cardNumber': '4111111111111111', 'cardCode': '123'},
         'contact': {'fullName': 'Test Person', 'city': 'Amman'}, 'document': {}}
SELECT = "(select, value) => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }"

# Finds what does not fit the theme on the screen that is open: text, icons and fields that are hard to read,
# and gray surfaces of the other theme. The contrast limits of WCAG AA count for the light theme only: the owner
# wants the dark one exactly as it is. A button may be the opposite of its page, and so is the short message.
AUDIT = '''theme => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    const parse = color => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
    const over = (top, under) => [0, 1, 2].map(at => top[at] * top[3] + under[at] * (1 - top[3]));
    const light = color => { const [r, g, b] = color.map(part => { part /= 255; return part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4; });
        return .2126 * r + .7152 * g + .0722 * b; };
    const contrast = (one, two) => { const [low, high] = [light(one), light(two)].sort((a, b) => a - b); return (high + .05) / (low + .05); };
    const root = [...document.querySelectorAll('dialog:modal')].at(-1) ?? document.body;
    const wrong = [];
    let seen = 0;
    const name = item => `${item.closest('[id]')?.id} ${item.tagName}.${item.className} "${(item.value || item.textContent).trim().replace(/\\s+/g, ' ').slice(0, 30)}"`;
    const behind = item => { // The color under an item, or null under a picture.
        const layers = [];
        for (let at = item; at; at = at.parentElement) {
            const style = getComputedStyle(at);
            if (at.matches('.icon') && at !== item) return null;
            if (style.backgroundImage !== 'none') return null;
            const color = parse(style.backgroundColor);
            if (color[3]) layers.push(color);
            if (color[3] === 1) break;
        }
        return layers.reverse().reduce((under, layer) => over(layer, under), theme === 'dark' ? [0, 0, 0] : [255, 255, 255]);
    };
    for (const item of [root, ...root.querySelectorAll('*')]) {
        const box = item.getBoundingClientRect(), style = getComputedStyle(item);
        if (box.width < 3 || box.height < 3 || !item.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            || item.matches('option, video, svg *') || item.closest(':disabled, .sr-only, .skip-link, .press-effect, [aria-disabled=true]')
            || item.closest('label')?.querySelector(':disabled')) continue;
        const own = parse(style.backgroundColor), icon = item.matches('.icon') && style.maskImage !== 'none';
        const gray = Math.max(...own.slice(0, 3)) - Math.min(...own.slice(0, 3)) < 45;
        if (!icon && !item.matches('button, a.main-button, #notice') && own[3] > .5 && gray && box.width * box.height > 1500
            && (theme === 'light' ? light(own) < .18 : light(own) > .6 && box.width * box.height > 20000)) wrong.push(`${name(item)}: ${style.backgroundColor} surface`);
        const field = item.matches('input:not([type=checkbox], [type=radio], [type=range], [type=file]), select, textarea');
        const text = field ? item.value || item.placeholder?.trim() : [...item.childNodes].some(node => node.nodeType === 3 && node.data.trim());
        if (!text && !icon) continue;
        const back = behind(icon ? item.parentElement : item);
        if (!back) continue;
        const color = parse(icon ? style.backgroundColor : field && !item.value ? getComputedStyle(item, '::placeholder').color : style.color);
        if (!color[3]) continue; // A label takes the place of this text.
        seen += 1;
        const size = parseFloat(style.fontSize), large = size >= 24 || size >= 18.66 && style.fontWeight >= 700;
        const ratio = contrast(over(color, back), back);
        if (theme === 'light' && ratio < (icon || large ? 3 : 4.5)) wrong.push(`${name(item)}: ${ratio.toFixed(2)}`);
    }
    return { seen, wrong: [...new Set(wrong)], scheme: getComputedStyle(root).colorScheme };
}'''


def note_hint(page, shown):
    """The hint of a secure note is only there while the note is empty. It always names the field."""
    expect(page.locator('#editor-note-caption')).to_have_css('opacity', '1' if shown else '0')
    expect(page.locator('#editor').get_by_role('textbox', name='Secure Note')).to_have_count(1)


def still(page):
    page.wait_for_function('document.getAnimations().every(item => item.playState === "finished" || item.effect.getTiming().iterations === Infinity)')


def close(page):
    page.locator('dialog:modal').last.evaluate('dialog => dialog.close()')


def screens(page):
    """Opens each screen the way a person does, and gives its name while it is open."""
    yield 'home empty'
    page.locator('[data-tab=browse]:visible').click()
    for section in SECTIONS:
        page.locator('#browse-panel').get_by_role('button', name=section, exact=True).click()
        yield f'empty {section}'
        page.locator('#browse-back').click()
    page.locator('[data-tab=home]:visible').click()
    for kind in ITEMS:
        page.locator('#add:visible, #empty-add:visible').click()
        still(page)
        if kind == 'password':
            yield 'create new'
        page.locator(f'.sheet-action[data-create-item={kind}]').click()
        still(page)
        if kind == 'document':
            yield 'choose document'
            page.locator('[data-document-type=passport]').click()
        yield f'add {kind}'
        if kind == 'note':
            text = page.locator('#editor [name=notes]')
            note_hint(page, True)
            text.press_sequentially('A')
            note_hint(page, False)
            text.press('Backspace')
            note_hint(page, True)
        page.locator('#editor [name=title]').fill(f'Test {kind}')
        for name, value in ITEMS[kind].items():
            page.locator(f'#editor [name={name}]').first.fill(value)
        if kind == 'password':
            page.locator('#generate').click()
            expect(page.locator('#generator-result')).not_to_be_empty()
            yield 'generator of the form'
            page.locator('[data-generator-mode=words]').click()
            yield 'generator of the form, words'
            page.locator('[data-generator-mode=characters]').click()
            page.locator('#generator-use-btn').click()
            page.locator('#editor-add-field').click()
            if not page.evaluate('document.documentElement.hasAttribute("data-wide")'):  # A laptop asks for the type in the same box.
                yield 'custom field types'
                page.locator('[data-custom-type=text]').click()
            page.locator('#custom-field-form [name=label]').fill('Test field')
            yield 'custom field name'
            page.locator('#custom-field-save').click()
            page.locator('.editor-custom-row').get_by_role('button', name='Field options').click()
            yield 'custom field menu'
            close(page)
        if kind == 'document':
            page.locator('#editor-document-details summary').click()
            page.locator('#editor [name=documentExpiry]').fill('2020-01-01')
            page.locator('#editor-set-reminder').click()
            yield 'reminder calendar'
            page.locator('#calendar-confirm').click()
        yield f'filled {kind}'
        page.locator('#editor-save').click()
        expect(page.locator('#editor')).to_be_hidden()
        expect(page.locator('#vault-empty')).to_be_hidden()  # The list has the new item.
    page.locator('[data-tab=browse]:visible').click()
    yield 'browse'
    page.locator('#browse-panel').get_by_role('button', name='Folders', exact=True).click()
    page.locator('#folder-empty-add').click()
    yield 'add folder'
    page.locator('#editor [name=title]').fill('Test folder')
    page.locator('#editor-save').click()
    expect(page.locator('#editor')).to_be_hidden()
    page.locator('#browse-back').click()
    for section in SECTIONS:
        page.locator('#browse-panel').get_by_role('button', name=section, exact=True).click()
        expect(page.locator('#workspace-heading')).to_have_text(section)
        yield f'browse {section}'
        if section in ('Passwords', 'Folders'):
            page.locator('#section-options').click()
            yield f'options {section}'
            close(page)
            page.locator('#records .more-item').first.click()
            yield f'menu {section}'
            close(page)
        page.locator('#browse-back').click()
    page.locator('[data-tab=home]:visible').click()
    yield 'home'
    page.locator('#home-options').click()
    yield 'options home'
    close(page)
    if not page.evaluate('document.documentElement.hasAttribute("data-wide")'):  # A long press selects on a phone only.
        page.locator('#records .record-open').first.click(delay=700)
        expect(page.locator('#select-count')).to_have_text('1 Selected')
        yield 'selecting'
        page.locator('#select-more').click()
        expect(page.locator('#select-menu .sheet-action').first).to_be_visible()
        yield 'menu selecting'
        close(page)
        page.locator('#select-close').click()
    for kind in ITEMS:
        page.locator('#records .record-open').filter(has_text=f'Test {kind}').click()
        yield f'details {kind}'
        if page.locator('#note-view').is_visible():
            page.locator('#note-more').click()
            yield f'menu {kind}'
            close(page)
            if kind == 'note':
                page.locator('#note-edit').click()
                expect(page.locator('#editor [name=notes]')).to_have_value('A test note')
                yield 'edit note'
                page.locator('#editor .browse-back').click()
            page.locator('#note-back').click()
        else:
            close(page)
    page.locator('#notifications-open').click()
    expect(page.locator('.notification-entry')).to_be_visible()
    yield 'notifications'
    # The same page when nothing is waiting.
    page.evaluate("""() => { for (const item of document.querySelectorAll('.notification-entry')) item.style.display = 'none';
        document.querySelector('#notifications-empty').hidden = false; }""")
    yield 'notifications empty'
    page.locator('#notifications-back').click()
    page.locator('[data-tab=tools]:visible').click()
    yield 'tools'
    for tool in ('Password Generator', 'Password Health', 'Data Breach Scanner', 'Emergency Access'):
        page.locator('#tools-panel').get_by_role('button', name=tool).click()
        expect(page.locator('dialog:modal')).to_have_count(1)
        yield tool.lower()
        if tool == 'Password Generator':
            page.locator('.generator-modes button').nth(1).click()
            yield 'word generator'
            page.locator('#generator-copy-btn').click()
            page.locator('#generator-history-open').click()
            yield 'generator history'
            page.locator('#generator-history-more').click()
            yield 'generator history options'
            close(page)
            close(page)
        close(page)
    page.locator('[data-tab=profile]:visible').click()
    yield 'profile'
    page.locator('#switch-account').click()
    expect(page.locator('#accounts-list li')).to_have_count(1)
    yield 'switch account'
    page.locator('#accounts-manage').click()
    yield 'manage accounts'
    page.locator('#accounts-list button').first.click()
    yield 'account menu'
    close(page)
    page.locator('#accounts-done').click()
    page.locator('#accounts-back').click()
    page.locator('#profile-settings').click()
    yield 'settings'
    close(page)
    # The dialogs that need a special state are opened directly.
    page.locator('[data-tab=home]:visible').click()
    for name in page.locator('dialog[id]').evaluate_all('items => items.map(item => item.id)'):
        # Empty until they are used: the two in the middle on a laptop, the last one while a phone selects items (see above).
        if name in ('item-view', 'editor', 'account-menu', 'history-box', 'select-menu'):
            continue
        if name == 'import-guide':
            page.locator('[data-import-from=chrome]').dispatch_event('click')
        else:
            page.evaluate('id => document.getElementById(id).showModal()', name)
        if name == 'manage-access':
            # The app closes it at its next access check, once a minute, because this account may not use it.
            page.evaluate("document.getElementById('manage-access').close = () => {}")
        yield f'dialog {name}'
        if name == 'manage-access':
            page.evaluate("delete document.getElementById('manage-access').close")
        close(page)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#locked')).to_be_visible()
    yield 'locked'
    page.locator('#accounts-open').click()
    page.locator('#new-vault').click()
    page.locator('#vault-name').fill('Second')
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-lock').click()
    expect(page.locator('#profile-picker')).to_have_text('Second')
    yield 'locked with two vaults'
    page.locator('#profile-field').click()
    yield 'vault list'
    page.locator('#vault-picker').get_by_role('button', name='New vault').click()
    expect(page.locator('#profile-picker')).to_have_text('New vault')
    yield 'create another vault'
    page.add_style_tag(content='#unlock-splash { display: grid !important; }')  # The app hides it by itself.
    yield 'start'


def use(page, theme):
    if page.locator('#theme-picker').count():
        page.locator('#theme-picker').evaluate(SELECT, theme)
    else:  # The sign-in page reads the theme when it opens.
        page.evaluate("theme => localStorage.setItem('hirz-theme', theme)", theme)
        page.reload()
    assert page.locator('html').get_attribute('data-theme') == theme
    still(page)


def check(page, platform, name, found):
    """Light, dark and light again, without a reload."""
    folder = os.getenv('HIRZ_UI_SCREENSHOTS')
    for theme in ('light', 'dark', 'light'):
        use(page, theme)
        seen = page.evaluate(AUDIT, theme)
        assert seen['seen'] or name == 'start', (platform, name)
        if name in ('filled note', 'edit note'):
            note_hint(page, False)
        if name == 'start':
            expect(page.locator('#unlock-splash')).to_be_visible()
            shown = page.locator('#unlock-splash').evaluate('item => getComputedStyle(item).backgroundColor')
            assert shown == {'light': 'rgb(246, 249, 251)', 'dark': 'rgb(0, 0, 0)'}[theme], shown
        if seen['scheme'] != theme:
            found.append(f'{platform}, {theme}, {name}: color-scheme {seen["scheme"]}')
        found += [f'{platform}, {theme}, {name}: {problem}' for problem in seen['wrong']]
    if folder:
        Path(folder).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(folder) / f'{platform}-{name.replace(" ", "-")}.png'), style='#notice { visibility: hidden; }')


def every_screen(browser, url, platform):
    size = {'web': (880, 720), 'android': (412, 860), 'windows': (880, 720)}[platform]
    context = browser.new_context(viewport={'width': size[0], 'height': size[1]},
                                  device_scale_factor=2 if os.getenv('HIRZ_UI_SCREENSHOTS') else 1)
    context.add_init_script(PLATFORMS[platform])
    page = context.new_page()
    page.set_default_timeout(10000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(url)
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    yield page, 'sign in'
    # The page for the code comes after a real first step. web/tests/two-step.py goes through it.
    page.evaluate("""() => { for (const id of ['google-sign-in', 'email-sign-in', 'lock-caption']) document.getElementById(id).hidden = true;
        document.getElementById('second-step').hidden = false; }""")
    yield page, 'sign-in code'
    register(page, url, f'theme-{uuid.uuid4().hex[:8]}@example.test')
    no_vault_here(page)
    yield page, 'choose a vault'
    choose_new(page)
    yield page, 'create vault'
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)
    for name in screens(page):
        yield page, name
    context.close()
    assert not errors, errors


if __name__ == '__main__':
    with serve('dist-emulator') as address, sync_playwright() as runner:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        problems = []
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            count = 0
            for opened, screen in every_screen(chromium, address, name):
                check(opened, name, screen, problems)
                count += 1
            print(f'Theme on {name}: {count} screens in light, dark and light again', flush=True)
        chromium.close()
        assert not problems, '\n' + '\n'.join(problems)
