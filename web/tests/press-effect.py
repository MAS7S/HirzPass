"""The press effect and the state after coming back. Run after npm run build: python3 web/tests/press-effect.py"""
import os
from base64 import b64encode
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from android_store import STORE

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'
ANDROID = '''window.androidBridge = {};
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings',
         'autofillTarget','configureSiteCredentials','openAutofillSettings','configureKeyboard']
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async () => ({supported:true,enabled:true,siteCredentials:true,keyboardEnabled:true,
            passkeyProviderEnabled:true,granted:true,automatic:true,changes:[]}) };''' + STORE

# Colors of a row and of everything around it that could light up with it.
PAINT = '''row => [row, row.parentElement].map(item => {
    const style = getComputedStyle(item);
    return [style.backgroundColor, style.backgroundImage, style.boxShadow, style.outlineStyle, style.borderColor].join();
}).join()'''
LAYERS = "document.querySelectorAll('.press-effect').length"
# Presses every visible control without clicking it, and describes the layers that are wrong.
PRESS_ALL = '''scope => {
    const root = document.querySelector(scope);
    const controls = [...root.querySelectorAll('button, summary, a[href], .setting-group label')].filter(item =>
        item.getClientRects().length && (scope !== '#shell' || !item.closest('dialog')) && item.matches(':not(:disabled)')
        && !item.querySelector(':disabled') && (item.tagName !== 'LABEL' || item.querySelector('[type=checkbox], [type=radio], select')));
    const wrong = [];
    for (const item of controls) {
        const box = item.getBoundingClientRect();
        const before = getComputedStyle(item).backgroundColor;
        item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerType: 'touch',
            clientX: box.left + box.width / 3, clientY: box.top + box.height / 2 }));
        const layer = item.querySelector(':scope > .press-effect');
        const name = `${scope} ${item.id || item.className || item.textContent}`;
        if (!layer || document.querySelectorAll('.press-effect').length !== 1) { wrong.push(name + ': no single layer'); continue; }
        const edge = layer.getBoundingClientRect();
        const style = getComputedStyle(layer);
        const color = getComputedStyle(layer.firstChild).backgroundColor;
        if (!['rgba(0, 0, 0, 0.06)', 'rgba(255, 255, 255, 0.08)'].includes(color)) wrong.push(`${name}: ${color}`);
        if (style.overflow !== 'hidden' || style.pointerEvents !== 'none'
            || style.borderTopLeftRadius !== getComputedStyle(item).borderTopLeftRadius) wrong.push(name + ': not clipped');
        if (edge.left < box.left - 1 || edge.right > box.right + 1 || edge.top < box.top - 1 || edge.bottom > box.bottom + 1)
            wrong.push(name + ': outside the row');
        if (getComputedStyle(item).backgroundColor !== before) wrong.push(name + ': background changed');
        document.dispatchEvent(new PointerEvent('pointercancel'));
        if (document.querySelector('.press-effect')) wrong.push(name + ': stays after a cancelled touch');
    }
    return [controls.length, wrong];
}'''


# The largest difference between two pictures. Redrawing may round a color by one step.
DIFFERENCE = '''async pictures => {
    const [first, second] = await Promise.all(pictures.map(async data => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + data;
        await image.decode();
        const canvas = document.createElement('canvas');
        [canvas.width, canvas.height] = [image.width, image.height];
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
    }));
    return first.length === second.length ? first.reduce((most, value, index) => Math.max(most, Math.abs(value - second[index])), 0) : 255;
}'''


def unlock(page, url):
    page.goto(url)
    page.locator('#master').fill(MASTER)
    page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)


def gone(page):
    page.wait_for_function(f'{LAYERS} === 0', timeout=2000)


def style_rules(page):
    """Hover only for a mouse, no :active, and focus never paints a background."""
    rules = page.evaluate('''() => {
        const found = [];
        // The laptop layout has its own hover rules. It follows what the hand uses with .touch-input.
        const walk = (list, media) => { for (const rule of list) {
            if (rule.selectorText?.includes('[data-wide]')) continue;
            if (rule.selectorText) found.push([rule.selectorText, media, rule.style.cssText]);
            if (rule.cssRules?.length) walk(rule.cssRules, rule.media ? rule.media.mediaText : media);
        } };
        for (const sheet of document.styleSheets) walk(sheet.cssRules, '');
        return found;
    }''')
    hover = [rule for rule in rules if ':hover' in rule[0]]
    assert hover and all(rule[1] == '(hover: hover) and (pointer: fine)' for rule in hover), hover
    assert not [rule for rule in rules if ':active' in rule[0]]
    # The thin line under an open tab is the only focus mark that is drawn with a background.
    painted = [rule for rule in rules if ':focus' in rule[0] and 'background' in rule[2] and '::after' not in rule[0]]
    assert not painted, painted


def autofill_rows(page):
    page.locator('[data-tab=profile]:visible').tap()
    page.locator('#profile-settings').tap()
    page.locator('#fill-settings').tap()
    expect(page.locator('#site-credentials')).to_be_visible()


def coming_back(page, android):
    """Tap, leave and return: the row looks exactly as before the tap."""
    devtools = page.context.new_cdp_session(page)
    if android:
        autofill_rows(page)
        rows = ['#keyboard-automation', '#site-credentials', '#open-system-autofill', '#open-autofill-help']
    else:
        page.locator('[data-tab=profile]:visible').tap()
        page.locator('#profile-settings').tap()
        rows = ['#open-authenticator', '#open-password-recovery', '#settings-import']
    for selector in rows:
        row = page.locator(selector)
        row.scroll_into_view_if_needed()
        gone(page)
        paint, picture = row.evaluate(PAINT), row.screenshot()
        open_dialogs = page.locator('dialog[open]').count()
        row.tap()
        assert row.evaluate(PAINT) == paint, selector
        page.wait_for_timeout(100)
        if page.locator('dialog[open]').count() > open_dialogs:  # A page of the app.
            page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
            page.wait_for_function('count => document.querySelectorAll("dialog[open]").length === count', arg=open_dialogs)
        else:  # A screen of the system: the page is hidden, then shown.
            other = page.context.new_page()
            other.bring_to_front()
            other.close()
            page.bring_to_front()
        gone(page)
        assert row.evaluate(PAINT) == paint, (selector, paint, row.evaluate(PAINT))
        # Whether the browser gives the focus back or keeps :hover on the row, nothing is painted.
        row.evaluate('row => row.focus()')
        pictures = [b64encode(data).decode() for data in (picture, row.screenshot())]
        assert page.evaluate(DIFFERENCE, pictures) <= 2, selector

    # The app goes to the background before the finger is lifted.
    row = page.locator(rows[1])
    row.evaluate("row => row.scrollIntoView({ block: 'center' })")
    box = row.bounding_box()
    touch = lambda kind, *points: devtools.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': list(points)})
    point = {'x': box['x'] + 60, 'y': box['y'] + box['height'] / 2}
    for event in ('visibilitychange', 'resume', 'pointercancel'):
        page.evaluate('''() => { window.pressed = undefined; document.addEventListener('pointerdown',
            () => { window.pressed = document.querySelectorAll('.press-effect').length; }, { once: true }); }''')
        touch('touchStart', point)
        page.wait_for_function('window.pressed === 1')
        assert page.evaluate(f"document.dispatchEvent(new Event('{event}')); {LAYERS}") == 0, event
        touch('touchCancel')
    # A finger that stays down does not keep the row lit.
    touch('touchStart', point)
    page.wait_for_function(f'{LAYERS} === 1', timeout=1000)
    page.wait_for_function(f'{LAYERS} === 0', timeout=1000)
    touch('touchCancel')
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    devtools.detach()


def every_control(page):
    total = 0
    for theme in ('light', 'dark'):
        page.evaluate('theme => { document.documentElement.dataset.theme = theme; }', theme)
        for tab in ('home', 'browse', 'tools', 'profile'):
            page.evaluate('tab => document.querySelector(`[data-tab=${tab}]`).click()', tab)
            count, wrong = page.evaluate(PRESS_ALL, '#shell')
            assert not wrong, (theme, tab, wrong)
            total += count
        for name in page.locator('dialog[id]').evaluate_all('items => items.map(item => item.id)'):
            count, wrong = page.evaluate(f'''id => {{ const dialog = document.getElementById(id); const open = dialog.open;
                if (!open) dialog.showModal();
                const result = ({PRESS_ALL})('#' + id);
                if (!open) dialog.close();
                return result; }}''', name)
            assert not wrong, (theme, wrong)
            total += count
    assert total > 250, total
    return total


def text_is_not_marked(page):
    """Only what a person types or copies can be marked: a double click marks the word under it, like a long press on a phone."""
    marked = 'getSelection().toString().trim()'
    for tab in ('home', 'browse', 'tools', 'profile'):
        page.locator(f'[data-tab={tab}]:visible').click()
        words = page.locator('#shell :is(h1, h2, p, strong, small, span[data-i18n]):visible')
        assert words.count() > 3, tab
        wrong = words.evaluate_all("items => items.filter(item => getComputedStyle(item).userSelect !== 'none').map(item => item.textContent)")
        assert not wrong, (tab, wrong)
    page.locator('[data-tab=browse]:visible').click()
    page.locator('#shell h1:visible, #shell h2:visible').first.dblclick()
    assert page.evaluate(marked) == '', page.evaluate(marked)
    for selector in ('#recovery-code', '#mfa-key', '#generator-result', '#search', '#master', 'textarea'):
        kept = page.locator(selector).first.evaluate('item => getComputedStyle(item).userSelect')
        assert kept in ('all', 'text'), (selector, kept)


def ripple(page, reduced):
    """It starts under the finger, spreads inside the row and ends within 400 ms."""
    page.emulate_media(reduced_motion='reduce' if reduced else 'no-preference')
    result = page.locator('[data-tab=tools]:visible').evaluate('''row => {
        const box = row.getBoundingClientRect();
        row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, clientX: box.left + 12, clientY: box.top + 9 }));
        const circle = row.querySelector('.press-effect > span');
        const [animation] = circle.getAnimations();
        animation.pause();
        const place = circle.getBoundingClientRect();
        const at = time => { animation.currentTime = time; return Number(getComputedStyle(circle).opacity); };
        const { duration } = animation.effect.getTiming();
        const shown = [at(0), at(duration * .3), at(duration - 1)];
        const value = { x: place.left + place.width / 2 - box.left, y: place.top + place.height / 2 - box.top, duration, shown,
            moves: animation.effect.getKeyframes().some(frame => frame.transform) };
        animation.play();
        return value;
    }''')
    assert abs(result['x'] - 12) < 1 and abs(result['y'] - 9) < 1, result
    assert result['duration'] <= (200 if reduced else 400) and result['moves'] != reduced, result
    assert result['shown'][0] == 0 and result['shown'][1] > 0.7 and result['shown'][2] < 0.02, result
    gone(page)


def mouse_and_keyboard(page):
    """A computer keeps a faint neutral hover and a visible keyboard focus."""
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    row = page.locator('#open-authenticator')
    page.mouse.move(2, 2)
    plain = row.evaluate(PAINT)
    row.hover()
    image = row.evaluate('row => getComputedStyle(row).backgroundImage')
    assert image.startswith('linear-gradient(') and ('rgba(0, 0, 0, 0.0' in image or 'rgba(255, 255, 255, 0.0' in image), image
    page.mouse.move(2, 2)
    assert row.evaluate(PAINT) == plain
    page.locator('#open-password-recovery').click()
    page.keyboard.press('Escape')
    expect(page.locator('#password-recovery')).to_be_hidden()
    page.mouse.move(2, 2)
    page.keyboard.press('Tab')
    page.keyboard.press('Shift+Tab')
    assert page.evaluate('getComputedStyle(document.activeElement).outlineStyle') == 'solid'
    page.keyboard.press('Escape')


def run(browser, url, name, **options):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, **options)
    page = context.new_page()
    page.set_default_timeout(10000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    if name == 'Android':
        page.add_init_script(ANDROID)
    unlock(page, url)
    style_rules(page)
    if options.get('has_touch'):
        coming_back(page, name == 'Android')
    else:
        mouse_and_keyboard(page)
    while page.locator('dialog[open]').count():
        page.evaluate("[...document.querySelectorAll('dialog[open]')].at(-1).close()")
    text_is_not_marked(page)
    total = every_control(page)
    ripple(page, False)
    ripple(page, True)
    # Leaving the page locks the vault, so this comes last.
    assert page.evaluate('''() => { document.querySelector('[data-tab=home]').dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, isPrimary: true }));
        const before = LAYERS; window.dispatchEvent(new Event('pagehide')); return [before, LAYERS]; }'''.replace('LAYERS', LAYERS)) == [1, 0]
    assert not errors, errors
    context.close()
    print(f'Press effect on {name}: passed, {total} controls', flush=True)


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=ROOT / 'dist')) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    address = f'http://127.0.0.1:{server.server_port}/'
    try:
        with sync_playwright() as runner:
            chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
            run(chromium, address, 'Android', has_touch=True, is_mobile=True)
            run(chromium, address, 'a computer with a touch screen', has_touch=True)
            run(chromium, address, 'a computer with a mouse')
            chromium.close()
    finally:
        server.shutdown()
