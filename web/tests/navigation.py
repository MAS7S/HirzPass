"""Back on every platform. Run after npm run build: python3 web/tests/navigation.py
The Windows part needs a signed-in account: npm run build:emulator, then --windows inside the emulators."""
import json
import os
import sys
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

from android_store import STORE
from extension_browser import choose_new, no_vault_here

ROOT = Path(__file__).resolve().parents[2]
MASTER = 'This is the local vault passphrase'
ANDROID = '''window.androidBridge = {};
    window.Capacitor = { PluginHeaders: [{name:'HirzDevice', methods:
        ['autofillStatus','setCaptureAllowed','autofillPending','clearClipboard','removeListener','keyboardSettings','autofillTarget']
        .map(name => ({name,rtype:'promise'})).concat([{name:'addListener',rtype:'callback'}])}],
        nativeCallback: () => 'fixture-listener',
        nativePromise: async () => ({supported:true,enabled:true,changes:[]}) };''' + STORE
WINDOWS = '''globalThis.isTauri = true;
    const callbacks = [], listeners = [];
    globalThis.fixtureEmit = (event, payload) => listeners.filter(item => item.event === event)
        .forEach(item => callbacks[item.handler]({ event, payload }));
    globalThis.__TAURI_INTERNALS__ = { transformCallback: callback => callbacks.push(callback) - 1, async invoke(command, args) {
        if (command === 'plugin:event|listen') return listeners.push(args);
        if (command === 'legacy_available') return false;
        if (command === 'sign_in_google') return TOKEN;
        if (command === 'read_store') return JSON.parse(localStorage.getItem('fixture.store')
            || '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}');
        if (command === 'write_store') {
            localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
            return true;
        }
        return 1;
    } };'''
# Every way to go back on each platform. "arrow" is the one on the page.
CONTROLS = {'web': ['arrow', 'browser', 'alt-left', 'mouse'], 'android': ['arrow', 'android'],
            'windows': ['arrow', 'alt-left', 'mouse', 'browser']}
ARROWS = '#note-back, #history-back, #notifications-back, #browse-back'

# What is on screen: the open dialogs from bottom to top, or the page below them.
STATE = '''() => {
    const visible = id => !document.getElementById(id).closest('[hidden]') && document.getElementById(id).offsetParent !== null;
    const page = visible('password-history-view') ? 'history' : visible('note-view') ? 'record'
        : visible('notifications-view') ? 'notifications' : visible('profile-panel') ? 'profile'
        : visible('tools-panel') ? 'tools' : visible('browse-panel') ? 'browse'
        : visible('locked') ? 'locked' : document.querySelector('#shell').classList.contains('home-layout') ? 'home'
        : document.querySelector('#workspace-heading').textContent;
    return [page, ...[...document.querySelectorAll('dialog[open]')].map(dialog => dialog.id)].join(' > ');
}'''


def shows(page, state):
    try:
        page.wait_for_function(f'state => ({STATE})() === state', arg=state, timeout=8000)
    except Exception as error:
        raise AssertionError(f'Expected {state!r}, found {page.evaluate(STATE)!r}') from error


def steps_match(page):
    """The browser history holds as many steps as the app, so its own button never leaves too early or too late."""
    page.wait_for_function('''() => history.state?.hirzStep !== undefined && window.lastStep === history.state.hirzStep
        || (window.lastStep = history.state?.hirzStep, false)''', polling=60)
    return page.evaluate('history.state.hirzStep')


def back(page, control, leaves=False):
    """`leaves` is for a step that opens another document. It then starts after the browser has answered this test."""
    if control == 'arrow':
        dialog = page.locator('dialog[open]')
        arrow = page.locator('dialog:modal').last.locator('[data-close], .item-view-header button').first if dialog.count() else page.locator(ARROWS).filter(visible=True)
        if arrow.count():
            return arrow.click()
        control = 'alt-left'  # The four main tabs and menus have no arrow.
    if control == 'android':
        page.evaluate('''leaves => {
            const press = () => { window.dispatchEvent(new Event('hirz-android-back')); };
            document.activeElement?.blur();
            if (leaves) setTimeout(press); else press();
        }''', leaves)
    elif control == 'browser':
        steps_match(page)
        page.evaluate('history.back()')
    elif control == 'alt-left':
        page.keyboard.press('Alt+ArrowLeft')
    else:
        cdp = page.context.new_cdp_session(page)
        for kind in ('mousePressed', 'mouseReleased'):
            cdp.send('Input.dispatchMouseEvent', {'type': kind, 'x': 100, 'y': 100, 'button': 'back', 'clickCount': 1})
        cdp.detach()


def scroll(page, selector, top):
    # On a phone the page stays still and `main` scrolls.
    target = f"document.querySelector('{selector or 'main'}')"
    at = f'Math.abs({target}.scrollTop - top) < 2'
    # A list may still be on its way, and a page can only scroll as far as its content.
    page.wait_for_function(f'top => {{ {target}.scrollTop = top; return {at}; }}', arg=top)
    return lambda: page.wait_for_function(f'top => {at}', arg=top, timeout=5000)


def rests(page, place):
    """Waits until `place` is the same twice, 200 ms apart."""
    page.evaluate('delete window.lastPlace')
    page.wait_for_function(f'''() => {{ const place = {place};
        const same = window.lastPlace === place; window.lastPlace = place; return same; }}''', polling=200)


def tab(page, name):
    page.locator(f'[data-tab={name}]:visible').click()


def unlock(page, create=False):
    page.locator('#master').fill(MASTER)
    if create:
        page.locator('#master-confirm').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#unlocked')).to_be_visible(timeout=20000)


def seed(page):
    logins = [{'type': 1, 'name': f'Account {index:02}', 'login': {'username': 'user', 'password': 'reused-one'}} for index in range(40)]
    data = {'encrypted': False, 'folders': [{'id': 'f', 'name': 'Work'}],
            'items': [*logins, {'type': 1, 'name': 'Zone', 'folderId': 'f', 'login': {'username': 'user', 'password': 'reused-one'}}]}
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    page.locator('#settings-import').click()
    page.locator('#import-passwords-file').set_input_files(
        {'name': 'bitwarden.json', 'mimeType': 'application/json', 'buffer': json.dumps(data).encode()})
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-dialog')).to_be_hidden(timeout=20000)
    # Importing leaves the page behind Settings alone.
    shows(page, 'profile > security-settings')
    page.locator('#security-settings [data-close]').click()
    shows(page, 'profile')
    tab(page, 'home')
    page.locator('#add:visible, #empty-add:visible').click()
    page.locator('.sheet-action[data-create-item=document]').click()
    page.locator('[data-document-type=passport]').click()
    page.locator('#editor [name=title]').fill('Old passport')
    page.locator('#editor-document-details summary').click()
    page.locator('#editor [name=documentExpiry]').fill('2020-01-01')
    page.locator('#editor-save').click()
    expect(page.locator('#editor')).to_be_hidden()


def record(page, title):
    return page.locator('#records .record-open').filter(has_text=title)


def settings_path(page, control):
    """Home > Profile > Settings > Password & recovery > Change master password, then back one by one."""
    tab(page, 'home')
    home = scroll(page, None, 400)
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    settings = scroll(page, '#security-settings', 200)
    page.locator('#open-password-recovery').click()
    page.locator('#change-master').click()
    trail = ['profile > security-settings > password-recovery > change-master-dialog',
             'profile > security-settings > password-recovery', 'profile > security-settings', 'profile', 'home']
    shows(page, trail[0])
    assert steps_match(page) == 4
    for state in trail[1:]:
        back(page, control)
        shows(page, state)
        if state.endswith('security-settings'):
            settings()
    home()
    assert steps_match(page) == 0


def every_settings_page(page, control):
    tab(page, 'tools')
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    opened = 0
    for row, dialog in [('fill-settings', 'autofill-settings'), ('open-authenticator', 'authenticator-settings'),
                        ('open-password-recovery', 'password-recovery'),
                        ('settings-import', 'import-data'), ('rename-vault', 'rename-vault-dialog'),
                        ('settings-sign-out', 'session-sheet'), ('settings-delete', 'session-sheet')]:
        if not page.locator(f'#{row}').is_visible():
            continue
        page.locator(f'#{row}').click()
        shows(page, f'profile > security-settings > {dialog}')
        back(page, control)
        shows(page, 'profile > security-settings')
        opened += 1
    assert opened >= 6
    back(page, control)
    shows(page, 'profile')
    page.locator('#cloud').click()
    shows(page, 'profile > sync')
    back(page, control)
    shows(page, 'profile')
    back(page, control)
    shows(page, 'tools')
    back(page, control)
    shows(page, 'home')


def browse_path(page, control):
    """Lists keep their search and position below a record and its password history."""
    tab(page, 'browse')
    page.get_by_role('button', name='Passwords', exact=True).click()
    shows(page, 'Passwords')
    page.locator('#search').fill('account')
    passwords = scroll(page, None, 500)
    record(page, 'Account 11').click()
    shows(page, 'record')
    page.locator('#note-more').click()
    shows(page, 'record > item-view')
    page.get_by_role('button', name='View Password History').click()
    shows(page, 'history')
    tab(page, 'tools')
    shows(page, 'tools')
    for state in ('history', 'record', 'Passwords'):
        back(page, control)
        shows(page, state)
        if state == 'record':
            expect(page.locator('#note-view-title')).to_have_text('Account 11')
    passwords()
    expect(page.locator('#search')).to_have_value('account')
    tab(page, 'profile')
    back(page, control)
    shows(page, 'Passwords')
    passwords()
    expect(page.locator('#records article')).to_have_count(40)
    # A menu closes first and leaves the page alone.
    page.locator('#section-options').click()
    shows(page, 'Passwords > collection-options')
    back(page, control)
    shows(page, 'Passwords')
    page.locator('#records .more-item').first.click()
    shows(page, 'Passwords > item-view')
    back(page, control)
    shows(page, 'Passwords')
    back(page, control)
    shows(page, 'browse')
    back(page, control)
    shows(page, 'home')


def folder_path(page, control):
    """Home > Tools > Browse > Folders > a folder > its item > the editor."""
    tab(page, 'tools')
    tab(page, 'browse')
    page.get_by_role('button', name='Folders', exact=True).click()
    record(page, 'Work').click()
    shows(page, 'Work')
    record(page, 'Zone').click()
    shows(page, 'record')
    page.locator('#note-edit').click()
    for state in ('record > editor', 'record', 'Work', 'Folders', 'browse', 'tools', 'home'):
        shows(page, state)
        if state != 'home':
            back(page, control)


def tools_path(page, control):
    """A result opened from a tool returns to that tool as it was."""
    tab(page, 'tools')
    page.get_by_role('button', name='Password Health', exact=True).click()
    page.locator('#health-filters button').nth(2).click()
    health = scroll(page, '#password-health', 300)
    page.locator('#health-results button').nth(20).evaluate('button => button.click()')
    shows(page, 'record')
    expect(page.locator('#tools-panel')).to_be_hidden()
    back(page, control)
    shows(page, 'tools > password-health')
    expect(page.locator('#health-filters button').nth(2)).to_have_attribute('aria-pressed', 'true')
    health()
    back(page, control)
    shows(page, 'tools')
    page.get_by_role('button', name='Data breach scanner').click()
    page.locator('#breach-scan-btn').click()
    page.locator('#breach-results button').nth(5).click()
    shows(page, 'record')
    back(page, control)
    shows(page, 'tools > breach-scanner')
    expect(page.locator('#breach-results button').first).to_be_visible()
    back(page, control)
    shows(page, 'tools')
    page.get_by_role('button', name='Password Generator', exact=True).click()
    page.locator('#generator-history-open').click()
    shows(page, 'tools > tool-generator > generator-history')
    back(page, control)
    shows(page, 'tools > tool-generator')
    page.locator('#generator-save-btn').click()
    shows(page, 'tools > tool-generator > editor')
    back(page, control)
    shows(page, 'tools > tool-generator')
    back(page, control)
    shows(page, 'tools')
    page.get_by_role('button', name='Emergency Access', exact=True).click()
    shows(page, 'tools > tool-emergency')
    back(page, control)
    shows(page, 'tools')
    back(page, control)
    shows(page, 'home')


def late_close(page):
    """The browser reports a closed dialog a moment later. By then a quick Back may have opened it again."""
    page.evaluate('''() => { window.lateClose = [];
        for (const id of ['password-health', 'breach-scanner']) {
            const dialog = document.getElementById(id);
            dialog.parentElement.addEventListener('close', event => {
                if (event.target !== dialog || !event.isTrusted) return;
                event.stopImmediatePropagation();
                window.lateClose.push(() => dialog.dispatchEvent(new Event('close')));
            }, { capture: true });
        }
    }''')
    def late():
        page.wait_for_function('window.lateClose.length === 1')
        page.evaluate('window.lateClose.pop()()')

    tab(page, 'tools')
    page.get_by_role('button', name='Password Health', exact=True).click()
    health = scroll(page, '#password-health', 300)
    page.locator('#health-results button').nth(20).evaluate('button => button.click()')
    shows(page, 'record')
    back(page, 'alt-left')
    expect(page.locator('#health-results button').first).to_be_visible()
    late()
    health()
    expect(page.locator('#health-filters')).to_be_visible()
    back(page, 'alt-left')
    shows(page, 'tools')
    late()
    assert page.locator('#health-results').text_content() == ''
    page.get_by_role('button', name='Data breach scanner').click()
    page.locator('#breach-scan-btn').click()
    page.locator('#breach-results button').nth(5).click()
    shows(page, 'record')
    back(page, 'alt-left')
    shows(page, 'tools > breach-scanner')
    late()
    expect(page.locator('#breach-results button').first).to_be_visible()
    back(page, 'alt-left')
    back(page, 'alt-left')
    shows(page, 'home')


def late_step(page):
    """A busy browser takes a step over a second late. The box for the master password stays open all the same."""
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    page.locator('#settings-delete').click()
    steps_match(page)
    page.evaluate('''() => {
        const go = history.go;
        history.go = delta => {
            delete history.go;
            setTimeout(() => { window.addEventListener('popstate', () => { window.lateStep = true; }, { once: true }); go.call(history, delta); }, 1500);
        };
    }''')
    page.keyboard.press('Escape')
    shows(page, 'profile > security-settings')
    page.locator('#settings-delete').click()
    page.locator('#session-sheet-submit').click()
    page.locator('#delete-vault-dialog [name=confirm]').check()
    page.get_by_role('button', name='Delete vault', exact=True).click()
    boxes = 'profile > security-settings > delete-vault-dialog > master-prompt'
    shows(page, boxes)
    page.wait_for_function('window.lateStep')
    steps_match(page)
    shows(page, boxes)
    for state in ('profile > security-settings > delete-vault-dialog', 'profile > security-settings', 'profile', 'home'):
        back(page, 'browser')
        shows(page, state)


def notifications_path(page, control, title):
    page.locator('#notifications-open').click()
    shows(page, 'notifications')
    page.locator('.notification-entry').click()
    shows(page, 'record')
    page.locator('#note-edit').click()
    shows(page, 'record > editor')
    back(page, control)
    shows(page, 'record')
    # Saving also returns to the item, with the new text.
    page.locator('#note-edit').click()
    page.locator('#editor [name=title]').fill(title)
    page.locator('#editor-save').click()
    shows(page, 'record')
    expect(page.locator('#note-view-title')).to_have_text(title)
    for state in ('notifications', 'home'):
        back(page, control)
        shows(page, state)


def lock_clears(page, control):
    """After locking, no way back or forward shows the vault, and nothing about it stays in the history."""
    tab(page, 'browse')
    page.get_by_role('button', name='Passwords', exact=True).click()
    record(page, 'Account 03').click()
    shows(page, 'record')
    page.evaluate("() => { const c = document.querySelector('#lock-on-hide'); if (!c.checked) c.click(); }")  # Off in a new vault.
    page.locator('#note-share').click()
    shows(page, 'record > share-dialog')
    assert steps_match(page) == 4
    assert page.evaluate('Object.keys(history.state)') == ['hirzStep']
    page.evaluate('''() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.away });
        window.away = true; document.dispatchEvent(new Event('visibilitychange')); window.away = false;
    }''')
    if page.evaluate('Boolean(globalThis.isTauri)'):
        # In the Windows app only the window knows when the user has left.
        shows(page, 'record > share-dialog')
        page.evaluate("fixtureEmit('hirz-left')")
    shows(page, 'locked')
    page.wait_for_function('history.state?.hirzStep === 0')
    page.evaluate('history.forward()')
    page.wait_for_timeout(150)
    shows(page, 'locked')
    page.wait_for_function('history.state?.hirzStep === 0')
    if control not in ('browser', 'mouse'):  # The browser's own ones leave the site here, as on Home.
        back(page, control if control != 'arrow' else 'android')
        page.wait_for_timeout(100)
        shows(page, 'locked')
    assert page.locator('#records').text_content() == '' and page.locator('#note-view-title').text_content() == ''
    unlock(page)
    shows(page, 'home')
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    steps_match(page)
    page.reload()
    page.wait_for_function('history.state?.hirzStep === 0', timeout=20000)
    expect(page.locator('#unlock-form')).to_be_visible(timeout=20000)
    unlock(page)
    shows(page, 'home')


def other_cases(page):
    # Back on Home does nothing inside the app.
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    shows(page, 'home')
    assert steps_match(page) == 0
    # Home is the first page: choosing it leaves nothing behind it.
    tab(page, 'browse')
    tab(page, 'tools')
    tab(page, 'home')
    assert steps_match(page) == 0
    # Several steps at once, as from the list on the browser's button.
    tab(page, 'browse')
    tab(page, 'tools')
    page.get_by_role('button', name='Password Generator', exact=True).click()
    assert steps_match(page) == 3
    page.evaluate('history.go(-2)')
    shows(page, 'browse')
    # The link for keyboard users adds no step.
    page.evaluate("document.querySelector('.skip-link').click()")
    page.wait_for_timeout(100)
    assert steps_match(page) == 1
    page.evaluate('history.back()')
    shows(page, 'home')
    # A folder that was deleted meanwhile is skipped.
    tab(page, 'browse')
    page.get_by_role('button', name='Folders', exact=True).click()
    record(page, 'Work').click()
    shows(page, 'Work')
    tab(page, 'browse')
    page.get_by_role('button', name='Folders', exact=True).click()
    page.locator('#records .more-item').click()
    page.locator('#item-view').get_by_role('button', name='Delete', exact=True).click()
    page.locator('#remove button.danger').click()
    expect(record(page, 'Work')).to_have_count(0)
    shows(page, 'Folders')  # The list changes just before the question closes.
    # Folders > Browse > (the deleted folder) > Folders > Browse > Home
    for state in ('browse', 'Folders', 'browse', 'home'):
        back(page, 'alt-left')
        shows(page, state)
    assert steps_match(page) == 0


def page_stays_still(page):
    """Dragging or scrolling over an open menu moves nothing behind it."""
    devtools = page.context.new_cdp_session(page)
    top = lambda: page.evaluate('document.querySelector("main").scrollTop')
    size = page.viewport_size
    x = size['width'] // 2

    def swipe(start, distance):
        touch = lambda kind, *points: devtools.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': list(points)})
        touch('touchStart', {'x': x, 'y': start})
        for part in range(1, 11):
            touch('touchMove', {'x': x, 'y': start + distance * part / 10})
        touch('touchEnd')

    def drag_everywhere():
        for y in (20, size['height'] // 2, size['height'] - 20):  # Beside the menu and on it.
            swipe(y, 250 if y < 300 else -250)
            page.mouse.move(x, y)
            page.mouse.wheel(0, 300)
            page.wait_for_timeout(150)  # A swipe goes on for a moment after the finger is lifted.

    if page.evaluate(STATE) != 'home':
        tab(page, 'home')
    tab(page, 'browse')
    page.get_by_role('button', name='Passwords', exact=True).click()
    scroll(page, None, 500)()
    width = page.evaluate('document.body.clientWidth')
    page.locator('#records .more-item').nth(15).evaluate('button => button.click()')
    shows(page, 'Passwords > item-view')
    assert page.evaluate('document.body.clientWidth') == width
    drag_everywhere()
    assert top() == 500, top()
    # The same when another window takes the place of the menu.
    page.locator('#item-view').get_by_role('button', name='Edit', exact=True).click()
    shows(page, 'Passwords > editor')
    drag_everywhere()
    assert top() == 500, top()
    back(page, 'alt-left')
    shows(page, 'Passwords')
    assert top() == 500 and page.evaluate('document.body.clientWidth') == width
    # The page itself scrolls again.
    swipe(size['height'] // 2, -200)
    page.wait_for_function('document.querySelector("main").scrollTop > 600')
    # The list goes on after the finger is lifted, and would carry the next check away from its place.
    rests(page, 'document.querySelector("main").scrollTop')
    devtools.detach()


def two_fingers_do_not_zoom(browser, url):
    context = browser.new_context(viewport={'width': 360, 'height': 800}, is_mobile=True, has_touch=True)
    page = context.new_page()
    page.goto(url + 'auth.html')
    expect(page.locator('#google-sign-in')).to_be_visible()
    devtools = context.new_cdp_session(page)
    touch = lambda kind, *places: devtools.send('Input.dispatchTouchEvent', {
        'type': kind, 'touchPoints': [{'x': x, 'y': 400, 'id': at} for at, x in enumerate(places)]})
    touch('touchStart', 150)
    touch('touchStart', 150, 210)
    for part in range(1, 13):
        touch('touchMove', 150 - part * 8, 210 + part * 8)
        page.wait_for_timeout(16)
    touch('touchEnd')
    page.wait_for_timeout(300)
    assert page.evaluate('[visualViewport.scale, visualViewport.width]') == [1, 360]
    context.close()


def only_the_list_moves(page):
    """The page fits the phone: nothing moves sideways, and the bars and the search field stay while the list moves."""
    devtools = page.context.new_cdp_session(page)
    size = page.viewport_size
    places = """() => [visualViewport.scale, scrollX, scrollY, document.documentElement.scrollWidth - innerWidth,
        document.documentElement.scrollHeight - innerHeight, ...['.app-bar', '#search', '.bottom-bar'].map(name =>
            Math.round(document.querySelector(name).getBoundingClientRect().top))]"""
    tab(page, 'home')
    scroll(page, None, 0)()
    # Right after the change to Home the search field is 2 pixels lower for a moment.
    rests(page, 'document.querySelector("#search").getBoundingClientRect().top')
    before = page.evaluate(places)
    assert before[:5] == [1, 0, 0, 0, 0], before
    for across, down in ((-120, 0), (0, -250)):
        touch = lambda kind, *points: devtools.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': list(points)})
        x, y = size['width'] / 2 - across / 2, 450
        touch('touchStart', {'x': x, 'y': y})
        for part in range(1, 11):
            touch('touchMove', {'x': x + across * part / 10, 'y': y + down * part / 10})
        touch('touchEnd')
    page.wait_for_function('document.querySelector("main").scrollTop > 100')
    mark = page.locator('#scroll-mark')
    box = mark.bounding_box()
    assert [box['width'], box['height']] == [5, 30] and box['x'] > size['width'] - 9, box
    assert mark.evaluate('mark => getComputedStyle(mark).pointerEvents') == 'none'
    assert page.evaluate(places) == before, (page.evaluate(places), before)
    expect(mark).to_be_hidden(timeout=4000)
    scroll(page, None, 0)()
    devtools.detach()


def password_health(page):
    """Not about Back: the seeded vault is also used to check Password Health in the same three versions."""
    login = lambda name, password, **more: {'type': 1, 'name': name, 'login': {'username': 'sara', 'password': password}, **more}
    items = [
        login('Words', 'iloveyou2024'), login('Name', 'Mohammed1990'), login('Swapped letters', 'P@ssword1234'),
        login('Streaming', 'Streaming@2023!'),
        login('Long ago', 'kV8#rT2!mQ9zLw', revisionDate='2020-05-01T10:00:00.000Z'),
        login('Solid', 'velvet-crane-piano-orbit'),
    ]
    if page.evaluate(STATE) != 'home':
        tab(page, 'home')
    tab(page, 'profile')
    page.locator('#profile-settings').click()
    page.locator('#settings-import').click()
    page.locator('#import-passwords-file').set_input_files({'name': 'bitwarden.json', 'mimeType': 'application/json',
        'buffer': json.dumps({'encrypted': False, 'items': items}).encode()})
    page.locator('#import-confirm-btn').click()
    expect(page.locator('#import-passwords-dialog')).to_be_hidden(timeout=20000)
    page.locator('#security-settings [data-close]').click()
    tab(page, 'tools')
    page.get_by_role('button', name='Password Health', exact=True).click()
    results = page.locator('#health-results')
    entry = lambda name: results.locator('li').filter(has=page.get_by_text(name, exact=True)).locator('small')
    for name in ('Words', 'Name', 'Swapped letters', 'Streaming'):
        expect(entry(name)).to_have_text('Weak')
    expect(entry('Long ago')).to_have_text('Over 180 days old')
    expect(entry('Solid')).to_have_count(0)
    page.locator('#password-health [data-close]').click()
    # The page of one item says the same.
    tab(page, 'browse')
    page.get_by_role('button', name='Passwords', exact=True).click()
    for name, text in (('Words', 'Weak Password'), ('Solid', 'Strong password'), ('Account 03', 'Weak Password · Reused')):
        record(page, name).click()
        expect(page.locator('#note-view').get_by_text(text, exact=True)).to_be_visible()
        page.locator('#note-back').click()


def run(page, platform):
    errors = []
    page.set_default_timeout(10000)
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('https://api.pwnedpasswords.com/range/*', lambda route: route.fulfill(
        status=200, content_type='text/plain', body='\n'.join(
            f'{suffix}:7' for suffix in SUFFIXES.get(route.request.url.rsplit('/', 1)[-1], []))))
    choose_new(page)
    unlock(page, create=True)
    seed(page)
    for number, control in enumerate(CONTROLS[platform]):
        for path in (settings_path, every_settings_page, browse_path, folder_path, tools_path):
            path(page, control)
        notifications_path(page, control, f'Passport {number}')
        lock_clears(page, control)
        print(f'Back on {platform} with {control}: passed', flush=True)
    other_cases(page)
    late_close(page)
    late_step(page)
    page_stays_still(page)
    only_the_list_moves(page)
    print(f'Page behind a menu on {platform}: passed', flush=True)
    password_health(page)
    print(f'Password Health on {platform}: passed', flush=True)
    assert not errors, errors


def hash_suffixes(password):
    from hashlib import sha1
    digest = sha1(password.encode()).hexdigest().upper()
    return {digest[:5]: [digest[5:]]}


SUFFIXES = hash_suffixes('reused-one')


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def open_windows(browser, url):
    email = f'windows-{uuid.uuid4().hex[:8]}@example.test'
    token = json.dumps({'sub': email, 'email': email, 'email_verified': True})
    request = Request(
        f'http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}',
        json.dumps({'fields': {'active': {'booleanValue': True}, 'updatedAt': {'timestampValue': '2026-12-13T00:00:00Z'}}}).encode(),
        headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'}, method='PATCH')
    with urlopen(request, timeout=10) as response:
        assert response.status == 200
    context = browser.new_context(viewport={'width': 420, 'height': 700})
    context.add_init_script(WINDOWS.replace('TOKEN', json.dumps(token)))
    page = context.new_page()
    page.goto(url)
    # The first start opens the sign-in page. Without a signed-in account there is nothing to go back to.
    expect(page).to_have_url(url + 'auth.html', timeout=20000)
    expect(page.locator('#google-sign-in')).to_be_enabled()
    expect(page.locator('#sign-in-back')).to_be_hidden()
    for control in ('android', 'alt-left'):  # The mouse button would leave for the blank page of this tab.
        back(page, control)
        page.wait_for_timeout(300)
        expect(page).to_have_url(url + 'auth.html')
    page.locator('#google-sign-in').click()
    expect(page).to_have_url(url, timeout=20000)
    no_vault_here(page)
    # With a signed-in account Back returns to it, the same with each control.
    for control in ('android', 'alt-left', 'mouse'):
        page.goto(url + 'auth.html')
        expect(page.locator('#sign-in-back')).to_be_visible()
        back(page, control, leaves=True)
        expect(page).to_have_url(url, timeout=20000)
        no_vault_here(page)
    return page


windows = '--windows' in sys.argv
directory = ROOT / ('dist-emulator' if windows else 'dist')
with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=directory)) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    address = f'http://127.0.0.1:{server.server_port}/'
    try:
        with sync_playwright() as runner:
            # Windows has a scroll bar that takes up room.
            chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'),
                                              ignore_default_args=['--hide-scrollbars'] if windows else None)
            if windows:
                run(open_windows(chromium, address), 'windows')
            else:
                two_fingers_do_not_zoom(chromium, address)
                for name in [arg for arg in sys.argv[1:] if arg in CONTROLS] or ['web', 'android']:
                    tab_page = chromium.new_context(viewport={'width': 390, 'height': 844}).new_page()
                    if name == 'android':
                        tab_page.add_init_script(ANDROID)
                    tab_page.goto(address)
                    run(tab_page, name)
            chromium.close()
    finally:
        server.shutdown()
