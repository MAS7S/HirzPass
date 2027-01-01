"""What must not wait for the regular check of every five minutes, which is switched off here: an upload that failed, a new
name, a live watch that stopped, and an account that lost its access. In the web, Android and Windows versions.

Run with the Firebase emulators, after `npm run build:emulator`:
python3 web/tests/fewer-reads.py [web] [android] [windows]
"""
import os
import re
import sys
import time
import uuid

from playwright.sync_api import expect, sync_playwright

from accounts import MASTER, PLATFORMS, PROJECT, Device, cloud
from extension_browser import ROOT, call, confirm_master, create_user, no_vault_here, serve, vault_to_delete

RULES = f'http://127.0.0.1:8187/emulator/v1/projects/{PROJECT}:securityRules'
INVITATION = f'http://127.0.0.1:8187/v1/projects/{PROJECT}/databases/(default)/documents/invitations/'
FIRESTORE = re.compile(r'127\.0\.0\.1:8187/')
COMMIT = re.compile(r'127\.0\.0\.1:8187/.*documents:commit')
# `endWatch()` lets the server end the live watch of the newest record with an error that is no refusal. It goes into the answer
# that Firestore is reading, with a number between two real messages, so the connection itself goes on.
STREAM = r'''(() => {
    const ask = window.fetch;
    let target, last, stream;
    window.fetch = async (input, options) => {
        let request = new Request(input, options);
        if (!request.url.includes('/Listen/')) return ask(request);
        const { method, headers, signal } = request, body = method === 'POST' ? await request.text() : undefined;
        // The server knows only its own numbers.
        request = new Request(request.url.replace(/AID=(\d+)\.5/, 'AID=$1'), { method, headers, signal, body });
        if (body !== undefined) {
            for (const [name, value] of new URLSearchParams(body)) {
                const query = name.endsWith('__data__') && JSON.parse(value).addTarget;
                if (query && JSON.stringify(query).includes('DESCENDING')) target = query.targetId;
            }
            return ask(request);
        }
        const text = new TextDecoder();
        const reading = ask(request).then(answer => {
            if (!answer.ok) throw new TypeError(`Refused with ${answer.status}`);
            return answer.body.getReader();
        });
        // The server begins its answer with the first message, but the app may already wait for it here.
        return new Response(new ReadableStream({
            start(controller) { stream = controller; },
            async pull(controller) {
                const { done, value } = await (await reading).read();
                if (done) {
                    if (stream === controller) stream = undefined; // Firestore asks for the next answer in a moment.
                    return controller.close();
                }
                for (const [, id] of text.decode(value, { stream: true }).matchAll(/\[\[(\d+),/g)) last = Number(id);
                if (window.late) await new Promise(done => setTimeout(done, window.late));
                controller.enqueue(value);
            },
            cancel: async reason => (await reading).cancel(reason),
        }));
    };
    window.endWatch = () => {
        if (!stream) return false;
        const cause = { code: 8, message: 'Too much for now' };
        const message = JSON.stringify([[last + 0.5, [{ targetChange: { targetChangeType: 'REMOVE', targetIds: [target], cause } }]]]);
        stream.enqueue(new TextEncoder().encode(`${message.length}\n${message}`));
        return true;
    };
})()'''


def publish(rules):
    call(RULES, {'rules': {'files': [{'name': 'firestore.rules', 'content': rules}]}}, 'PUT')


def until(page, done, seconds, what):
    end = time.monotonic() + seconds
    while not done():
        assert time.monotonic() < end, what
        page.wait_for_timeout(100)


def failed_upload(device, uid):
    """The change goes up by itself soon after the server takes it again, and then nothing more is asked."""
    page, before, tries = device.page, cloud(uid), []

    def refuse(route):
        tries.append(time.monotonic())
        route.abort()

    page.route(COMMIT, refuse)
    device.save('Waits for the server')
    # Firestore repeats it five times by itself. After that only the app can do it.
    until(page, lambda: len(tries) == 5, 40, 'The upload was not tried')
    assert cloud(uid) == before
    page.unroute(COMMIT)
    until(page, lambda: cloud(uid) == before + 1, 20, 'The failed upload was not tried again')


def renamed(device, other):
    """A new name shows on the other device at once, also when its upload failed first."""
    page, tries = other.page, []

    def refuse(route):
        tries.append(route)
        route.abort()

    page.route(COMMIT, refuse)
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#rename-vault').click()
    page.locator('#rename-vault-dialog [name=name]').fill('Renamed elsewhere')
    page.locator('#rename-vault-dialog .main-button').click()
    page.locator('#security-settings [data-close]').first.click()
    until(page, lambda: len(tries) == 5, 40, 'The new name was not sent')
    page.unroute(COMMIT)
    expect(device.page.locator('#current-vault-name')).to_have_text('Renamed elsewhere', timeout=20_000)


def quiet_when_nothing_waits(device):
    """An open vault keeps its connection, and asks the server for nothing."""
    page, asked = device.page, []
    page.wait_for_timeout(4000)

    def watch(request):
        if FIRESTORE.search(request.url) and request.method == 'POST':
            asked.append(request.url)

    page.on('request', watch)
    page.wait_for_timeout(28_000)  # Longer than the regular check of before.
    page.remove_listener('request', watch)
    assert asked == [], asked


def stopped_watch(device, other):
    """The server ends the watch of the records with an error. It starts again, and one sync brings what was missed."""
    page = device.page
    page.wait_for_function('() => endWatch()')
    other.save('Saved without a watch')
    page.wait_for_timeout(2500)
    expect(page.locator('#records')).not_to_contain_text('Saved without a watch')
    expect(page.locator('#records')).to_contain_text('Saved without a watch', timeout=15_000)
    other.save('Seen after the restart')
    expect(page.locator('#records')).to_contain_text('Seen after the restart', timeout=10_000)


def refused_for_a_while(device, other):
    """The server refuses the records, although the account is approved. The vault stays open and goes on by itself."""
    page, rules = device.page, (ROOT / 'firestore.rules').read_text()
    listed = 'allow read: if isApprovedOwner(uid) && exists(vaultPath(uid));'
    assert rules.count(listed) == 1, 'The rule for the list of records has changed'
    closed = rules.replace(listed, listed.replace('read', 'get'))
    publish(closed)
    try:
        device.context.set_offline(True)
        page.wait_for_function('() => !navigator.onLine')
        device.context.set_offline(False)
        page.wait_for_timeout(3000)
        other.save('Missed by the watch')
        page.wait_for_timeout(3000)
        expect(page.locator('#records')).not_to_contain_text('Missed by the watch')
        device.unlocked()  # The account is still approved, so the vault stays open.
    finally:
        publish(rules)
    expect(page.locator('#records')).to_contain_text('Missed by the watch', timeout=70_000)
    other.save('Seen by the new watch')
    expect(page.locator('#records')).to_contain_text('Seen by the new watch', timeout=70_000)


def second_page(device, other):
    """Two open pages share the saved vault. The one that hears later shows what the other one has read already."""
    page = device.context.new_page()
    page.goto(device.url)
    page.locator('#master').fill(MASTER)
    page.locator('#unlock-submit').click()
    expect(page.locator('#records')).to_contain_text('First login', timeout=20_000)
    page.wait_for_timeout(2000)
    page.evaluate('window.late = 2000')
    other.save('For both pages')
    for shown in (device.page, page):
        expect(shown.locator('#records')).to_contain_text('For both pages', timeout=15_000)
    page.close()


def deleted_while_locked(device, other):
    """A vault that another device deletes for good goes from the locked page as well."""
    device.page.locator('[data-tab=profile]:visible').click()
    device.page.locator('#profile-lock').click()
    expect(device.page.locator('#master')).to_be_visible()
    page = other.page
    page.locator('[data-tab=profile]:visible').click()
    page.locator('#profile-settings').click()
    page.locator('#settings-delete').click()
    page.locator('#session-sheet-submit').click()
    page.locator('#delete-vault-dialog [name=scope]').select_option('both')
    page.locator('#delete-vault-dialog [name=confirm]').check()
    page.locator('#delete-vault-dialog').get_by_role('button', name='Delete vault').click()
    confirm_master(page, MASTER, vault_to_delete(page))
    expect(device.page.locator('#vault-choice')).to_be_visible(timeout=15_000)
    assert device.vaults() == []


def access_removed(device, email):
    """The server refuses the next change, and the vault closes at once."""
    page = device.page
    call(f'{INVITATION}{email}?updateMask.fieldPaths=active', {'fields': {'active': {'booleanValue': False}}}, 'PATCH', owner=True)
    began = time.monotonic()
    device.save('After the removal')
    expect(page).to_have_url(device.url + 'auth.html', timeout=10_000)
    expect(page.locator('#auth-error')).to_contain_text('needs an invitation')
    print(f'  {device.platform}: closed {time.monotonic() - began:.1f} s after the change', flush=True)


def run(browser, url, platform):
    email = f'reads-{uuid.uuid4().hex[:8]}@example.test'
    uid = create_user(email)
    device = Device(browser, url, platform, regular_sync=False)
    device.context.add_init_script(STREAM)
    device.sign_in_first(email)
    device.create_vault(MASTER)
    device.save('First login')
    device.sync('Link current vault')
    device.sync()
    other = Device(browser, url, 'web', regular_sync=False)
    other.sign_in_first(email)
    no_vault_here(other.page)
    other.page.locator('#choose-download').click()
    expect(other.page.locator('#lock-title')).to_have_text('Unlock your vault', timeout=25000)
    other.unlock(MASTER)

    failed_upload(device, uid)
    renamed(device, other)
    quiet_when_nothing_waits(device)
    stopped_watch(device, other)
    refused_for_a_while(device, other)
    if platform == 'web':  # The apps have one window.
        second_page(device, other)
    deleted_while_locked(device, other)
    other.close()
    device.create_vault(MASTER)
    device.save('In a new vault')
    device.sync('Link current vault')
    device.sync()
    access_removed(device, email)
    device.close()
    print(f'Without the regular check on {platform}: failed upload, new name, stopped watch, deleted vault and removed access passed', flush=True)


if __name__ == '__main__':
    with sync_playwright() as runner, serve('dist-emulator') as address:
        chromium = runner.chromium.launch(executable_path=os.getenv('HIRZ_CHROMIUM'))
        for name in [name for name in PLATFORMS if name in sys.argv] or PLATFORMS:
            run(chromium, address, name)
        chromium.close()
