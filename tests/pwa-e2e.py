"""Chromium checks for the hosted bundle, its offline cache and Firebase emulators."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from base64 import b64encode
from contextlib import ExitStack, contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "web/tests"))
import freeze
from android_store import STORE
from extension_browser import open_google

MASTER = "This is the local vault passphrase"
EMAIL = "session@example.test"
PASSWORD_EMAIL = "password@example.test"
OWNER_EMAIL = "owner@example.test"
AR = json.loads((ROOT / "web" / "src" / "locales" / "ar.json").read_text())
EN = json.loads((ROOT / "web" / "src" / "locales" / "en.json").read_text())
HEADERS = json.loads((ROOT / "firebase.json").read_text())["hosting"]["headers"]
CSP = HEADERS[0]["headers"][0]["value"]
AUTH_CSP = HEADERS[1]["headers"][0]["value"]


@contextmanager
def serve(directory, *, emuls=False):
    class TestHandler(SimpleHTTPRequestHandler):
        def do_GET(self):
            if self.path.split("?")[0] == "/open":
                self.path = "/index.html"
            super().do_GET()

        def end_headers(self):
            on_auth_page = self.path.split("?")[0] == "/auth.html"
            policy = AUTH_CSP if on_auth_page else CSP
            if emuls:
                policy = policy.replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:9099 http://127.0.0.1:8187")
                if on_auth_page:
                    policy = policy.replace("frame-src ", "frame-src http://127.0.0.1:9099 ")
            self.send_header("Content-Security-Policy", policy)
            super().end_headers()

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), partial(TestHandler, directory=directory)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()


def open_settings(page):
    if page.locator('#security-settings').evaluate('(dialog) => dialog.open'):
        return
    if not page.locator('#profile-settings').is_visible():
        page.locator('[data-tab="profile"]:visible').click()
    page.locator('#profile-settings').click()


def open_settings_page(page, row, dialog):
    """Open one of the pages that Settings links to."""
    open_settings(page)
    if not page.locator(f"#{dialog}").evaluate("dialog => dialog.open"):
        page.locator(f"#{row}").click()
    expect(page.locator(f"#{dialog}")).to_be_visible()


def open_password_recovery(page):
    open_settings_page(page, "open-password-recovery", "password-recovery")


def close_settings_page(page):
    """Go back from an open page to Settings."""
    page.locator(".feature-settings-dialog[open] [data-close]").click()
    expect(page.locator(".feature-settings-dialog[open]")).to_have_count(0)
    expect(page.locator("#security-settings")).to_be_visible()


def close_settings(page):
    if page.locator(".feature-settings-dialog[open]").count():
        close_settings_page(page)
    if page.locator('#security-settings').evaluate('(dialog) => dialog.open'):
        page.locator('#security-settings [data-close]').first.click()
        go_home(page)


def is_wide(page):
    """Whether the page has the header and the sidebar of a laptop instead of the bottom bar."""
    return page.evaluate("document.documentElement.hasAttribute('data-wide')")


def go_home(page):
    if is_wide(page):  # The gear is on every page there, so Settings leads back to the vault itself.
        page.locator('[data-side="vault"]').click()
        return
    # Closing Settings returns to the page it was opened from.
    expect(page.locator('[data-tab="profile"]:visible')).to_have_attribute("aria-current", "page")
    page.locator('[data-tab="home"]:visible').click()


def open_sync(page):
    """Cloud sync. The unlock screen has it on Switch account, and an empty vault on Profile."""
    expect(page.locator("#unlock-splash")).to_be_hidden(timeout=20000)
    from_unlock = page.locator(".unlock-layout #accounts-open:visible")
    empty = page.locator(".vault-empty-layout [data-tab=profile]:visible")
    expect(page.locator("#cloud:visible").or_(from_unlock).or_(empty).first).to_be_visible()
    if from_unlock.is_visible():
        from_unlock.click()
        page.locator("#lock-cloud").click()
        return
    if empty.is_visible():
        empty.click()
    page.locator("#cloud").click()


def lock_app(page):
    close_settings(page)
    if page.locator('#unlocked').is_visible():
        page.locator('[data-tab="profile"]:visible').click()
        page.locator('#profile-lock').click()


def log_out(page):
    close_settings(page)
    if page.locator('#unlocked').is_visible():
        page.locator('[data-tab="profile"]:visible').click()
        page.locator('#profile-logout').click()
    else:
        open_sync(page)
        page.locator('#sync').get_by_role('button', name='Sign out', exact=True).click()


def choose_new(page):
    """Leads to the page that creates a vault. Right after a sign-in the user chooses first."""
    choice, form = page.locator("#choose-new"), page.locator("#master-confirm")
    expect(choice.or_(form).filter(visible=True).first).to_be_visible(timeout=20000)
    if choice.is_visible():
        choice.click()


def open_vault(page, *, create=False):
    if create:
        choose_new(page)
    page.locator("#master").fill(MASTER)
    if create:
        page.locator("#master-confirm").fill(MASTER)
    page.locator("#unlock-submit").click()
    expect(page.locator("#unlocked")).to_be_visible(timeout=20000)
    postpone_recovery_code(page)
    if create:  # A new vault starts without these. vault-settings.py checks that; the checks here use them.
        page.evaluate("""() => { for (const id of ['lock-on-hide', 'site-icons', 'authenticator-switch']) {
            const control = document.getElementById(id);
            if (!control.checked) control.click();
        } }""")


def postpone_recovery_code(page):
    # A synced vault without a recovery code asks for one the first time it opens on a device.
    if page.locator("#recovery-later").is_visible():
        page.locator("#recovery-later").click()


def confirm_master(page, password, vault=None):
    """Answers the box that asks for the master password, and for the name of a `vault` that is deleted."""
    if vault:
        page.locator("#master-prompt [name=vault]").fill(vault)
    page.locator("#master-prompt [name=password]").fill(password)
    page.locator("#master-prompt button[type=submit]").click()
    expect(page.locator("#master-prompt")).to_be_hidden(timeout=20000)


def turn_on_quick_unlock(page):
    page.locator("#biometric-switch").click()
    confirm_master(page, MASTER)
    expect(page.locator("#biometric-switch")).to_be_checked(timeout=20000)


def new_recovery_code(page, password):
    page.locator("#recovery-reset-submit").click()
    confirm_master(page, password)
    expect(page.locator("#recovery-confirm")).to_be_visible(timeout=20000)
    return page.locator("#recovery-code").text_content()


def hide_app(page):
    """Hide the page as switching to another app does, with "Lock when leaving the app" on for the open vault."""
    page.evaluate("""() => { const lock = document.getElementById('lock-on-hide'); if (!lock.checked) lock.click(); }""")
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    expect(page.locator("#unlocked")).to_be_hidden()


def leave_app(page):
    """Switch away, then start the app again."""
    hide_app(page)
    page.reload()
    expect(page.locator("#unlock-form")).to_be_visible(timeout=20000)


def wait_for_sign_in(page, email):
    """After a restart, wait until the app shows the signed-in account again."""
    open_sync(page)
    expect(page.locator("#sync-status")).to_contain_text(email, timeout=20000)
    page.locator("#sync [data-close]").click()
    expect(page.locator("#sync")).to_be_hidden()


def close_recovery_status(page, key):
    """The answer about a code stays on screen until the user closes it."""
    expect(page.locator("#recovery-status")).to_have_text(EN[key], timeout=20000)
    page.wait_for_timeout(300)
    page.get_by_role("button", name=EN["recovery.understood"], exact=True).click()
    expect(page.locator("#recovery-status-dialog")).to_be_hidden()


def confirm_recovery_code(page):
    page.locator("#recovery-confirm").click()
    expect(page.locator("#recovery-reset-dialog")).to_be_hidden(timeout=20000)


def recover_vault(page, code, next_password, *, works=True):
    page.locator("#recover-vault").click()
    page.locator("#recover-form [name=code]").fill(code)
    page.locator("#recover-form [name=password]").fill(next_password)
    page.locator("#recover-form [name=confirm]").fill(next_password)
    page.locator("#recover-form button[type=submit]").click()
    if works:
        # A recovery opens the vault and offers the replacement code straight away.
        expect(page.locator("#recovery-confirm")).to_be_visible(timeout=25000)
        return page.locator("#recovery-code").text_content()
    expect(page.locator("#recover-form .form-message")).to_have_text(EN["error.wrongMaster"], timeout=20000)
    expect(page.locator("#locked")).to_be_visible()
    page.locator("#recover-dialog [data-close]").click()


def add_password(page):
    """Open the form of a new password. On a laptop, the page of an empty vault offers the types itself."""
    start = page.locator(".start-card[data-create-item=password]")
    expect(page.locator("#add:visible, #empty-add:visible").or_(start).filter(visible=True)).to_have_count(1)
    if start.is_visible():
        start.click()
        return
    page.locator("#add:visible, #empty-add:visible").click()
    page.locator(".sheet-action[data-create-item=password]").click()


def save_record(page, title, *, username="", editing=False, generate=False):
    if editing:
        page.locator("#records .more-item").click()
        page.get_by_role("button", name="Edit", exact=True).click()
    else:
        add_password(page)
    page.locator("#editor [name=title]").fill(title)
    if username:
        page.locator("#editor [name=username]").fill(username)
    if generate:
        page.locator("#generate").click()
        expect(page.locator("#generator-result")).not_to_be_empty()
        page.locator("#generator-use-btn").click()
        expect(page.locator("#tool-generator")).to_be_hidden()
        expect(page.locator("#editor [name=password]")).not_to_have_value("")
    page.get_by_role("button", name="Save account").click()
    expect(page.locator("#editor")).not_to_be_visible()
    expect(page.locator("#vault-empty")).to_be_hidden()  # The list has the new item.


def create_google_fixture(email, subject):
    token = json.dumps({"sub": subject, "email": email, "email_verified": True})
    request = Request(
        "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key",
        json.dumps({"requestUri": "http://localhost", "returnSecureToken": True,
                    "postBody": urlencode({"providerId": "google.com", "id_token": token})}).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urlopen(request, timeout=10) as response:
        account = json.load(response)
        assert account["email"].casefold() == email.casefold()
        return account["localId"]


def cloud_header_fixture(uid, method, fields=None, *, suffix=""):
    request = Request(
        f"http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/users/{uid}/vault/header{suffix}",
        data=json.dumps({"fields": fields}).encode() if fields is not None else None,
        headers={"Authorization": "Bearer owner", "Content-Type": "application/json"},
        method=method,
    )
    with urlopen(request, timeout=10) as response:
        return json.load(response)


def google_login(page, url, email, *, approved=True):
    page.goto(url)
    expect(page).to_have_url(url + "auth.html", timeout=20000)
    expect(page.locator("#google-sign-in img")).to_be_visible()
    open_google(page).locator(".js-reuse-account").filter(has_text=email.lower()).evaluate("(account) => account.click()")
    if not approved:
        expect(page.locator("#auth-error")).to_contain_text("needs an invitation", timeout=20000)
        expect(page).to_have_url(url + "auth.html")
        return
    expect(page).to_have_url(url, timeout=20000)
    expect(page.locator("#unlock-form, #vault-choice").filter(visible=True)).to_be_visible(timeout=20000)
    open_sync(page)


def sync_now(page):
    open_sync(page)
    page.get_by_role("button", name="Sync now", exact=True).click()
    expect(page.locator("#sync")).not_to_be_visible(timeout=25000)


def wait_until(page, script, *, arg=None, timeout=5000):
    """Poll an async check. wait_for_function accepts its pending promise as success without waiting."""
    deadline = time.monotonic() + timeout / 1000
    while not page.evaluate(script, arg):
        if time.monotonic() > deadline:
            raise AssertionError(f"Condition not met within {timeout} ms: {script.strip()[:200]}")
        page.wait_for_timeout(50)


def hold(locator):
    locator.click(delay=600)


def local_test(browser, url):
    context = browser.new_context(viewport={"width": 390, "height": 844}, accept_downloads=True,
                                  permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    page.goto(url)
    expect(page.locator("html")).to_have_attribute("lang", "en")
    expect(page.locator("html")).to_have_attribute("dir", "ltr")
    page.clock.install()
    page.locator("#vault-name").fill("Personal vault")
    open_vault(page, create=True)
    expect(page.locator("#current-vault-name")).to_have_text("Personal vault")
    open_settings(page)
    page.locator("#theme-picker").select_option("dark")
    expect(page.locator("html")).to_have_attribute("data-theme", "dark")
    page.locator("#theme-picker").select_option("light")
    expect(page.locator("html")).to_have_attribute("data-theme", "light")
    page.locator("#theme-picker").select_option("system")
    page.locator("#rename-vault").click()
    page.locator("#rename-vault-dialog [name=name]").fill("Renamed vault")
    page.locator("#rename-vault-dialog .main-button").click()
    expect(page.locator("#current-vault-name")).to_have_text("Renamed vault")
    close_settings(page)
    save_record(page, "Offline fixture", username="plaintext-sentinel", generate=True)
    expect(page.get_by_text("Offline fixture", exact=True)).to_be_visible()
    account = page.locator("#records article").filter(has_text="Offline fixture").locator(".record-open")
    expect(page.get_by_role("button", name="Copy password", exact=True)).to_have_count(0)
    page.evaluate("navigator.clipboard.writeText('before')")
    hold(account)
    expect(page.locator("#note-view")).to_be_hidden()
    expect(page.locator("#select-count")).to_have_text("1 Selected")
    assert page.evaluate("navigator.clipboard.readText()") == "before"
    page.locator("#select-close").click()

    def copy_with_keys():
        account.focus()
        page.keyboard.press("Control+c")
        expect(page.locator("#notice")).to_contain_text("Password copied")

    copy_with_keys()
    assert len(page.evaluate("navigator.clipboard.readText()")) == 20
    open_settings(page)
    page.locator("#clear-clipboard-btn").click()
    assert page.evaluate("navigator.clipboard.readText()") == ""
    close_settings(page)
    copy_with_keys()
    page.clock.fast_forward(15_100)
    wait_until(page, "async () => (await navigator.clipboard.readText()) === ''")
    copy_with_keys()
    lock_app(page)
    wait_until(page, "async () => (await navigator.clipboard.readText()) === ''")
    open_vault(page)
    page.locator("#search").fill("missing")
    expect(page.get_by_text("No matching accounts")).to_be_visible()
    page.locator("#search").fill("plaintext")
    expect(page.locator("#vault-header-bar")).to_be_hidden()
    expect(page.locator("#category-filter, #export")).to_have_count(0)
    page.locator('[data-tab="browse"]:visible').click()
    page.get_by_role("button", name="Passwords", exact=True).click()
    expect(page.get_by_text("Offline fixture", exact=True)).to_be_visible()
    expect(page.locator(".app-bar")).to_be_hidden()

    page.locator('[data-tab="home"]:visible').click()
    open_settings(page)
    with page.expect_download() as event:
        page.locator("#settings-export").click()
    exported = event.value.path().read_text()
    assert "plaintext-sentinel" not in exported and MASTER not in exported
    assert json.loads(exported)["records"]

    page.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=20000)
    page.close()
    context.set_offline(True)
    page = context.new_page()
    page.goto(url, wait_until="domcontentloaded")
    page.clock.install()
    open_vault(page)
    expect(page.get_by_text("Offline fixture", exact=True)).to_be_visible()
    page.locator("#records .more-item").click()
    page.get_by_role("button", name="Move to Trash", exact=True).click()
    page.locator("#remove").get_by_role("button", name="Move to Trash").click()
    expect(page.get_by_text("Start adding items")).to_be_visible()
    lock_app(page)
    page.locator("#accounts-open").click()
    page.locator("#import").click()
    page.locator("#restore [name=backup]").set_input_files({
        "name": "fixture.json", "mimeType": "application/json", "buffer": exported.encode(),
    })
    page.locator("#restore [name=password]").fill(MASTER)
    page.locator("#restore").get_by_role("button", name="Import", exact=True).click()
    expect(page.get_by_text("Offline fixture", exact=True)).to_be_visible(timeout=20000)
    snapshots = page.evaluate("""async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('password-vault', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = reject;
      });
      return Promise.all(['vaults', 'records', 'outbox'].map(name => new Promise((resolve, reject) => {
        const request = db.transaction(name).objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = reject;
      })));
    }""")
    assert "plaintext-sentinel" not in json.dumps(snapshots) and MASTER not in json.dumps(snapshots)
    page.locator('[data-tab="browse"]:visible').click()
    page.get_by_role("button", name="Passwords", exact=True).click()
    page.clock.fast_forward(301_000)
    expect(page.get_by_text("The vault locked due to inactivity.")).to_be_visible()
    expect(page.locator("#records")).to_be_empty()
    expect(page.locator("#shell")).not_to_have_class(re.compile(r"collection-layout|home-layout"))
    context.close()
    print("PWA: offline reopen, CRUD, search, categories, Rust generation, clipboard, backup and restore passed")



def language_test(browser, url):
    context = browser.new_context(viewport={"width": 1365, "height": 900})
    page = context.new_page()
    page.goto(url)
    expect(page.locator("#settings-language")).to_have_value("en")
    expect(page.locator(".auth-logo")).to_be_visible()

    page.evaluate("localStorage.setItem('hirz.language', 'ar')")
    page.reload()
    page.locator("#master").fill(MASTER)
    expect(page.locator("html")).to_have_attribute("lang", "ar")
    expect(page.locator("html")).to_have_attribute("dir", "rtl")
    expect(page).to_have_title(AR["app.title"])
    expect(page.locator("#master")).to_have_value(MASTER)
    expect(page.locator(".app-bar select")).to_have_count(0)
    expect(page.locator("#lock-title")).to_have_text(AR["vault.createTitle"])
    page.locator("#master-confirm").fill("a different master password")
    page.locator("#unlock-submit").click()
    expect(page.locator("#notice")).to_have_text(AR["error.masterMismatch"])

    open_vault(page, create=True)
    expect(page.locator("#workspace-title-bar")).to_be_hidden()
    expect(page.locator("#search")).to_have_attribute("placeholder", AR["laptop.search"])
    expect(page.locator("#sidebar")).to_be_hidden()  # The bottom bar is for phones.
    nav_bounds = page.locator(".laptop-side").bounding_box()
    assert nav_bounds["y"] + nav_bounds["height"] == page.viewport_size["height"]
    add_password(page)
    expect(page.locator("#editor [name=title]")).to_be_visible()
    expect(page.locator("#editor").get_by_role("button", name=AR["generator.generate"])).to_be_visible()
    page.locator("#editor [name=title]").fill("Bilingual account")
    page.get_by_role("button", name=AR["account.save"], exact=True).click()
    expect(page.get_by_text("Bilingual account", exact=True)).to_be_visible()
    expect(page.locator("#list-heading")).to_have_text(AR["account.count.one"])

    open_settings(page)
    page.locator("#settings-language").select_option("en")
    close_settings(page)
    expect(page.locator("html")).to_have_attribute("dir", "ltr")
    expect(page.get_by_text("Bilingual account", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Copy password", exact=True)).to_have_count(0)
    expect(page.locator("#records .record-open")).to_have_attribute("data-press-copy", "")
    save_record(page, "2 Bilingual account")
    expect(page.locator("#records .record-open")).to_have_count(2)
    expect(page.locator("#records .letter-divider")).to_have_count(0)  # The table of a laptop has no letters.
    open_settings(page)
    page.locator("#settings-language").select_option("ar")
    close_settings(page)
    page.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=20000)
    page.close()
    context.set_offline(True)
    page = context.new_page()
    page.set_viewport_size({"width": 360, "height": 780})
    page.goto(url, wait_until="domcontentloaded")
    expect(page.locator("html")).to_have_attribute("dir", "rtl")
    expect(page.locator("#settings-language")).to_have_value("ar")
    open_vault(page)
    expect(page.get_by_text("Bilingual account", exact=True)).to_be_visible()
    expect(page.locator("#records .letter-divider")).to_have_text(["#", "B"])
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    context.close()
    print("Localization: English and Arabic, RTL and LTR, live switching, and saved preference offline passed")

def device_backup_test(browser, url):
    with browser.new_context() as context:
        page = context.new_page()
        # Substitute an isolated test filesystem for the native directory picker.
        page.add_init_script("window.showDirectoryPicker = () => navigator.storage.getDirectory()")
        page.goto(url)
        open_vault(page, create=True)
        open_settings(page)
        page.locator("#device-backup-choose").click()
        wait_until(page, """async () => {
          const request = indexedDB.open('password-vault', 1);
          const db = await new Promise(resolve => request.onsuccess = () => resolve(request.result));
          const rows = await new Promise(resolve => {
            const read = db.transaction('vaults').objectStore('vaults').getAll();
            read.onsuccess = () => resolve(read.result);
          });
          db.close();
          return rows.some(row => row.deviceBackup?.savedAt);
        }""", timeout=20000)
        close_settings(page)
        save_record(page, "Automatic backup fixture")
        wait_until(page, """async () => {
          const root = await navigator.storage.getDirectory();
          for await (const directory of root.values()) {
            try {
              const file = await (await directory.getFileHandle('hirz-backup-2.json')).getFile();
              if (JSON.parse(await file.text()).records.length === 1) return true;
            } catch {}
          }
          return false;
        }""")
        backup = page.evaluate("""async () => {
          const root = await navigator.storage.getDirectory();
          for await (const directory of root.values()) {
            if (directory.kind !== 'directory' || !directory.name.startsWith('Hirz-')) continue;
            const oldFile = await (await directory.getFileHandle('hirz-backup-1.json')).getFile();
            const newFile = await (await directory.getFileHandle('hirz-backup-2.json')).getFile();
            return { old: await oldFile.text(), current: await newFile.text() };
          }
        }""")
        assert len(json.loads(backup["old"])["records"]) == 0
        assert "Automatic backup fixture" not in backup["current"]
        open_settings(page)
        expect(page.locator("#device-backup-switch")).to_be_checked()

    with browser.new_context() as restored:
        page = restored.new_page()
        # Collect page-side errors so a flaky restore reports its real cause, not only the generic UI message.
        page_log = []
        page.on("console", lambda message: page_log.append(f"console.{message.type}: {message.text}")
                if message.type in ("error", "warning") else None)
        page.on("pageerror", lambda error: page_log.append(f"pageerror: {error}"))
        page.goto(url)
        page.locator("#import").click()
        page.locator("#restore [name=backup]").set_input_files({
            "name": "hirz-backup-2.json", "mimeType": "application/json", "buffer": backup["current"].encode(),
        })
        page.locator("#restore [name=password]").fill(MASTER)
        page.locator("#restore").get_by_role("button", name="Import", exact=True).click()
        try:
            expect(page.get_by_text("Automatic backup fixture", exact=True)).to_be_visible(timeout=20000)
        except AssertionError:
            current = backup["current"]
            try:
                json.loads(current)
                parses = True
            except ValueError as error:
                parses = f"no ({error})"
            status = page.locator("#restore [role=status]")
            print("Device backup restore diagnostics:")
            print(f"  backup bytes={len(current.encode())} parses_as_json={parses} head={current[:80]!r} tail={current[-40:]!r}")
            print(f"  status text={status.first.inner_text() if status.count() else None!r}")
            print(f"  restore dialog open={page.locator('#restore').evaluate('node => node.open')}")
            print(f"  page log ({len(page_log)} entries):")
            for line in page_log[-20:]:
                print(f"    {line[:300]}")
            raise
    print("Device backup: automatic encrypted snapshots, previous copy retention, and clean-profile restore passed")


def update_test(browser):
    with tempfile.TemporaryDirectory() as folder, browser.new_context() as context:
        directory = Path(folder)
        shutil.copytree(ROOT / "dist", directory, dirs_exist_ok=True)
        index = (directory / "index.html").read_text()
        (directory / "index.html").write_text(index.replace("<body", '<body data-release="old"', 1))
        latest_worker = (directory / "sw.js").read_text()
        (directory / "sw.js").write_text("""
const cacheName = 'hirz-shell-legacy-test';
self.addEventListener('install', event => event.waitUntil(
  caches.open(cacheName).then(cache => cache.add('/index.html'))
));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode === 'navigate' && new URL(event.request.url).pathname === '/') {
    event.respondWith(caches.open(cacheName).then(cache => cache.match('/index.html')));
  }
});
""")
        with serve(directory) as url:
            page = context.new_page()
            page.goto(url)
            expect(page.locator("body")).to_have_attribute("data-release", "old")
            page.wait_for_function("() => navigator.serviceWorker.controller !== null")
            page.evaluate("""() => {
              window.hirzUpdate = new Promise(resolve => {
                navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
              });
            }""")
            (directory / "index.html").write_text(index)
            worker_file = directory / "sw.js"
            legacy_mtime = worker_file.stat().st_mtime
            worker_file.write_text(latest_worker)
            # SimpleHTTPRequestHandler validates only to whole-second precision.
            os.utime(worker_file, (legacy_mtime + 2, legacy_mtime + 2))
            opened = context.new_page()
            opened.goto(url + "open")
            expect(opened.locator("body")).not_to_have_attribute("data-release", "old")
            page.evaluate("""async () => {
              const registration = await navigator.serviceWorker.getRegistration();
              await registration.update();
              await Promise.race([
                window.hirzUpdate,
                new Promise((_, reject) => setTimeout(() => reject(new Error('Update did not take control')), 20000))
              ]);
            }""")
            page.reload()
            expect(page.locator("body")).not_to_have_attribute("data-release", "old")
            context.set_offline(True)
            opened.reload(wait_until="domcontentloaded")
            expect(opened.locator("#locked")).to_be_visible()
    print("PWA updates: legacy bypass, activation with an open tab, and offline fallback passed")


def passkey_test(browser, url):
    with browser.new_context(viewport={"width": 390, "height": 844}) as context:
        context.add_init_script('''(() => {
          const mode = localStorage.getItem('fixture.webauthnGetMode');
          if (!mode || !navigator.credentials?.get) return;
          const originalGet = navigator.credentials.get.bind(navigator.credentials);
          navigator.credentials.get = (...args) => {
            if (mode === 'hold') {
              return new Promise(resolve => {
                window.__resolvePendingPasskey = () => resolve(originalGet(...args));
              });
            }
            if (mode === 'not-allowed') {
              return Promise.reject(Object.assign(new Error('User gesture required'), { name: 'NotAllowedError' }));
            }
            return originalGet(...args);
          };
        })();''')
        page = context.new_page()
        cdp = context.new_cdp_session(page)
        cdp.send("WebAuthn.enable")
        cdp.send("WebAuthn.addVirtualAuthenticator", {"options": {
            "protocol": "ctap2", "ctap2Version": "ctap2_1", "transport": "internal",
            "hasResidentKey": True, "hasUserVerification": True, "hasPrf": True,
            "isUserVerified": True, "automaticPresenceSimulation": True,
        }})
        page.goto(url.replace("127.0.0.1", "localhost"))
        expect(page.locator("#unlock-splash")).to_be_hidden()
        page.locator("#vault-name").fill("Passkey vault")
        open_vault(page, create=True)
        save_record(page, "Passkey fixture")
        open_settings(page)
        turn_on_quick_unlock(page)
        close_settings(page)
        page.wait_for_function("() => navigator.serviceWorker.controller !== null")
        context.set_offline(True)
        page.evaluate("localStorage.setItem('fixture.webauthnGetMode', 'hold')")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => typeof window.__resolvePendingPasskey === 'function'")
        # Another extension can hold the request, so the password can be typed meanwhile.
        expect(page.locator("#unlock-splash")).to_be_hidden()
        assert page.locator("#unlock-splash").evaluate("el => getComputedStyle(el).backgroundColor") == "rgb(246, 249, 251)"
        assert page.evaluate("""() => {
          const field = document.getElementById('master').getBoundingClientRect();
          const hit = document.elementFromPoint(field.left + field.width / 3, field.top + field.height / 2);
          return Boolean(hit?.closest('#unlock-form'));
        }""")
        expect(page.locator("#passkey-unlock")).to_have_text("Cancel fingerprint")
        page.evaluate("localStorage.removeItem('fixture.webauthnGetMode'); window.__resolvePendingPasskey();")
        expect(page.locator("#unlock-splash")).to_be_hidden(timeout=20000)
        expect(page.locator("#unlocked")).to_be_visible()
        expect(page.get_by_text("Passkey fixture", exact=True)).to_be_visible(timeout=20000)

        page.evaluate("localStorage.setItem('fixture.webauthnGetMode', 'not-allowed')")
        page.reload(wait_until="domcontentloaded")
        expect(page.locator("#unlock-splash")).to_be_hidden(timeout=20000)
        expect(page.locator("#passkey-unlock")).to_be_visible()
        expect(page.locator("#unlock-form")).to_be_visible()
        expect(page.locator("#notice")).to_be_hidden()

        page.evaluate("localStorage.removeItem('fixture.webauthnGetMode')")
        page.reload(wait_until="domcontentloaded")
        expect(page.locator("#unlock-splash")).to_be_hidden()
        expect(page.get_by_text("Passkey fixture", exact=True)).to_be_visible(timeout=20000)
        lock_app(page)
        expect(page.locator("#unlock-form")).to_be_visible()
        page.locator("#passkey-unlock").click()
        expect(page.get_by_text("Passkey fixture", exact=True)).to_be_visible(timeout=20000)
        open_settings(page)
        page.locator("#biometric-switch").uncheck()
        expect(page.locator("#biometric-switch")).not_to_be_checked()
        close_settings(page)
        lock_app(page)
        expect(page.locator("#passkey-unlock")).to_be_hidden()
        open_vault(page)
        expect(page.get_by_text("Passkey fixture", exact=True)).to_be_visible()
        open_settings(page)
        turn_on_quick_unlock(page)
        close_settings(page)
        forget_vault(page, "Passkey vault", then="Create your vault")  # Without an account there is nothing to choose or download.
    print("WebAuthn: local enrollment, offline passkey unlock, removal, and password fallback passed")


def change_vault_password(page, new_password):
    open_password_recovery(page)
    page.locator("#change-master").click()
    dialog = page.locator("#change-master-dialog")
    dialog.locator("[name=next]").fill(new_password)
    dialog.locator("[name=confirm]").fill(new_password)
    dialog.get_by_role("button", name="Change master password").click()
    confirm_master(page, MASTER)
    expect(page.locator("#locked")).to_be_visible(timeout=20000)
    page.locator("#master").fill(MASTER)
    page.locator("#unlock-submit").click()
    expect(page.locator("#notice")).to_contain_text("incorrect")
    page.locator("#master").fill(new_password)
    page.locator("#unlock-submit").click()
    expect(page.locator("#unlocked")).to_be_visible(timeout=20000)
    postpone_recovery_code(page)


def delete_vault_copy(page, scope, password):
    open_settings(page)
    page.locator("#settings-delete").click()
    page.locator("#session-sheet-submit").click()
    dialog = page.locator("#delete-vault-dialog")
    dialog.locator("[name=scope]").select_option(scope)
    dialog.locator("[name=confirm]").check()
    dialog.get_by_role("button", name="Delete vault").click()
    help_text = page.locator("#master-prompt-help").text_content()
    name = help_text.split("\u2068")[1].split("\u2069")[0] if "\u2068" in help_text else None  # A vault can have no name.
    confirm_master(page, password, name)
    expect(page.locator("#locked")).to_be_visible(timeout=30000)


def forget_vault(page, label, then="Choose a vault"):
    lock_app(page)
    if page.locator("#profile-picker").is_visible() and page.locator("#profile-picker").inner_text() != label:
        page.locator("#profile-field").click()
        page.locator("#profile-options").get_by_role("button", name=label, exact=True).click()
    page.locator("#accounts-open").click()
    page.locator("#lock-forget").click()
    dialog = page.locator("#forget-vault-dialog")
    expect(dialog).to_contain_text("from this device only")
    dialog.get_by_role("button", name="Sign out of vault").click()
    expect(page.locator("#profile-field")).to_be_hidden()
    expect(page.locator("#lock-title")).to_have_text(then)  # The forgotten vault was the last one here.
    expect(page.locator("#passkey-unlock")).to_be_hidden()


def password_test(browser, url, admin):
    with browser.new_context() as context:
        page = context.new_page()
        page.goto(url)
        expect(page).to_have_url(url + "auth.html", timeout=20000)
        form = page.locator("#email-sign-in")
        form.locator("[name=email]").fill(PASSWORD_EMAIL)
        form.locator("[name=password]").fill("Password fixture for Hirz")
        form.get_by_role("button", name="Create sync account").click()
        expect(page.locator("#auth-error")).to_contain_text("verification link", timeout=20000)
        registration_feedback = page.locator("#auth-error").text_content()
        form.locator("[name=password]").fill("Password fixture for Hirz")
        form.get_by_role("button", name="Create sync account").click()
        expect(page.locator("#auth-error")).to_have_text(registration_feedback, timeout=20000)
        with urlopen("http://127.0.0.1:9099/emulator/v1/projects/demo-password-vault/oobCodes", timeout=10) as response:
            codes = json.load(response)["oobCodes"]
        verification = next(code["oobLink"] for code in codes if code["email"] == PASSWORD_EMAIL)
        assert verification.startswith("http://127.0.0.1:9099/")
        with urlopen(verification, timeout=10) as response:
            assert response.status == 200
        form.locator("[name=password]").fill("Password fixture for Hirz")
        form.get_by_role("button", name="Sign in", exact=True).click()
        expect(page.locator("#auth-error")).to_contain_text("needs an invitation", timeout=20000)
        expect(page).to_have_url(url + "auth.html")
        admin.locator("#manage-form [name=email]").fill(PASSWORD_EMAIL)
        admin.get_by_role("button", name="Approve email").click()
        expect(admin.locator("#access-list")).to_contain_text(PASSWORD_EMAIL)
        form.locator("[name=password]").fill("Password fixture for Hirz")
        form.get_by_role("button", name="Sign in", exact=True).click()
        expect(page).to_have_url(url, timeout=20000)
        expect(page.locator("#accounts-open")).to_be_visible(timeout=20000)
        open_sync(page)
        expect(page.get_by_role("button", name="Download cloud vault")).to_be_visible(timeout=20000)
        assert page.get_by_role("button", name="Manage access").count() == 0
        page.locator("#sync").get_by_role("button", name="Back").click()
        choose_new(page)
        page.locator("#vault-name").fill("Shared maintenance vault")
        open_vault(page, create=True)
        for index in range(10):
            save_record(page, "Vault maintenance fixture" if index == 0 else f"Cloud deletion fixture {index}")
        open_sync(page)
        page.get_by_role("button", name="Link current vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)
        new_password = "This is the changed vault passphrase"
        change_vault_password(page, new_password)
        expect(page.get_by_text("Vault maintenance fixture", exact=True)).to_be_visible()
        delete_vault_copy(page, "cloud", new_password)
        page.locator("#master").fill(new_password)
        page.locator("#unlock-submit").click()
        expect(page.get_by_text("Vault maintenance fixture", exact=True)).to_be_visible(timeout=20000)
        open_sync(page)
        page.get_by_role("button", name="Link current vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)
        delete_vault_copy(page, "local", new_password)
        open_sync(page)
        page.get_by_role("button", name="Download cloud vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)
        page.locator("#master").fill(new_password)
        page.locator("#unlock-submit").click()
        expect(page.get_by_text("Vault maintenance fixture", exact=True)).to_be_visible(timeout=20000)
        postpone_recovery_code(page)
        with browser.new_context(storage_state=context.storage_state(indexed_db=True)) as revoked:
            other = revoked.new_page()
            other.goto(url)
            expect(other.locator("#profile-picker")).to_have_text("Shared maintenance vault")
            other.locator("#master").fill(new_password)
            other.locator("#unlock-submit").click()
            expect(other.get_by_text("Vault maintenance fixture", exact=True)).to_be_visible(timeout=20000)

            # The check of the access that began with the page can still run, and a second one would only join it. The answer
            # writes the approval again.
            other.evaluate("""() => {
                localStorage.setItem('hirz.lockOnHide', 'false');
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                localStorage.removeItem('hirz.approval.demo-password-vault');
                document.dispatchEvent(new Event('visibilitychange'));
            }""")
            other.wait_for_function("() => localStorage.getItem('hirz.approval.demo-password-vault') !== null")

            # Simulate Firebase rejecting the refresh token after an account password reset.
            refresh_url = "**/securetoken.googleapis.com/v1/token?*"
            revoked.route(refresh_url, lambda route: route.fulfill(
                status=400, json={"error": {"code": 400, "message": "INVALID_ID_TOKEN"}},
                headers={"Access-Control-Allow-Origin": "*"},
            ))
            with other.expect_request(refresh_url):
                other.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(other.locator("#unlocked")).to_be_hidden(timeout=10000)
            expect(other.locator("#unlock-form")).to_be_hidden()
            expect(other).to_have_url(url + "auth.html", timeout=20000)  # The session has ended, so the sign-in page opens.
            expect(other.locator("#sign-in-back")).to_be_hidden()
            assert other.evaluate("localStorage.getItem('hirz.approval.demo-password-vault')") is None

        with browser.new_context(storage_state=context.storage_state(indexed_db=True)) as peer:
            other = peer.new_page()
            other.goto(url)
            expect(other.locator("#profile-picker")).to_have_text("Shared maintenance vault")
            delete_vault_copy(page, "both", new_password)
            other.reload()
            expect(other.locator("#lock-title")).to_have_text("Choose a vault", timeout=20000)
            expect(other.locator("#profile-field")).to_be_hidden()
        open_sync(page)
        page.get_by_role("button", name="Download cloud vault").click()
        expect(page.locator("#sync .form-message")).to_contain_text("no cloud vault", ignore_case=True)
    print("Vault maintenance: cloud password rotation, individual copy deletion, and combined deletion passed")


def windows_sign_in_test(browser, url, admin):
    email = "desktop-google@example.test"
    token = json.dumps({"sub": "hirz-desktop-fixture", "email": email, "email_verified": True})
    with browser.new_context(viewport={"width": 980, "height": 700}) as context:
        context.add_init_script('''(() => {
          globalThis.isTauri = true;
          globalThis.__TAURI_INTERNALS__ = {
            transformCallback: () => 1,
            async invoke(command, args) {
              switch (command) {
              case 'plugin:event|listen': return 1;
              case 'set_capture_allowed': return;
              case 'legacy_available': return false;
              case 'hello_enroll':
                if (typeof args.profileId !== 'string') throw Error('Missing vault ID');
                return { credentialId: 'C'.repeat(43), protected: [8, 0, 2], secret: Array(32).fill(7) };
              case 'hello_assert':
                if (localStorage.getItem('fixture.cancelHello')) throw 'passkey.windowsCanceled';
                if (typeof args.profileId !== 'string' || args.credentialId !== 'C'.repeat(43)) {
                  throw Error('Missing Windows Hello credential');
                }
                return Array(32).fill(7);
              case 'hello_remove':
                if (typeof args.profileId !== 'string') throw Error('Missing vault ID');
                return;
              case 'read_store':
                return JSON.parse(localStorage.getItem('fixture.store') ||
                  '{"revision":0,"data":{"vaults":[],"records":[],"outbox":[]}}');
              case 'write_store':
                localStorage.setItem('fixture.store', JSON.stringify({ revision: args.revision + 1, data: args.data }));
                return true;
              case 'sign_in_google':
                if (!localStorage.getItem('fixture.desktopToken')) throw 'access.windowsGoogleMissing';
                return localStorage.getItem('fixture.desktopToken');
              case 'choose_backup_directory':
                if (localStorage.getItem('fixture.cancelChooseBackup')) return { canceled: true, directory: null };
                return { canceled: false, directory: { kind: 'windows-dir', path: 'C:\\Users\\Fixture\\Documents\\Hirz-fixture' } };
              case 'backup_directory_permission':
                return { state: args?.directory?.kind === 'windows-dir' && args?.directory?.path ? 'granted' : 'prompt' };
              case 'write_device_backup': {
                if (args?.directory?.kind !== 'windows-dir' || !['hirz-backup-1.json', 'hirz-backup-2.json'].includes(args?.fileName)) {
                  throw 'backup.deviceFailed';
                }
                const writes = JSON.parse(localStorage.getItem('fixture.deviceBackups') || '{}');
                writes[args.fileName] = args.encrypted;
                localStorage.setItem('fixture.deviceBackups', JSON.stringify(writes));
                return { ok: true };
              }
              case 'save_backup':
                if (localStorage.getItem('fixture.cancelSaveBackup')) return { canceled: true };
                localStorage.setItem('fixture.savedBackup', JSON.stringify({ name: args.name, encrypted: args.encrypted }));
                return { canceled: false };
              default: throw Error('Unexpected Tauri command: ' + command);
              }
            }
          };
          localStorage.setItem('hirz-theme', 'dark');
        })();''')
        page = context.new_page()
        page.goto(url)
        expect(page).to_have_url(url + "auth.html", timeout=20000)
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        for label in ("Continue with Google", "Sign in", "Create sync account", "Reset sync password"):
            expect(page.get_by_role("button", name=label, exact=True)).to_be_visible()
        expect(page.get_by_label("Email address")).to_be_visible()
        expect(page.get_by_label("Sync account password", exact=True)).to_be_visible()
        expect(page.locator("#sign-in-back")).to_be_hidden()
        page.locator("#google-sign-in").click()
        expect(page.locator("#auth-error")).to_contain_text("administrator must configure")
        assert len(context.pages) == 1
        page.evaluate("(token) => localStorage.setItem('fixture.desktopToken', token)", token)
        page.locator("#google-sign-in").click()
        expect(page.locator("#auth-error")).to_contain_text("needs an invitation", timeout=20000)
        expect(page).to_have_url(url + "auth.html")

        admin.locator("#manage-form [name=email]").fill(email)
        admin.get_by_role("button", name="Approve email").click()
        expect(admin.locator(".access-row").filter(has_text=email)).to_be_visible()
        page.locator("#google-sign-in").click()
        expect(page).to_have_url(url, timeout=20000)
        expect(page.locator("#lock-title")).to_have_text("Choose a vault", timeout=20000)
        open_vault(page, create=True)
        open_settings(page)
        turn_on_quick_unlock(page)
        close_settings(page)
        page.evaluate("localStorage.setItem('fixture.cancelHello', 'true')")
        page.reload()
        expect(page.locator("#lock-title")).to_have_text("Unlock your vault", timeout=20000)
        expect(page.locator("#unlock-splash")).to_be_hidden()
        expect(page.locator("#notice")).to_be_hidden()
        expect(page.locator("#unlock-form")).to_be_visible()
        expect(page.locator("#passkey-unlock")).to_be_visible()
        expect(page.locator("#unlocked")).to_be_hidden()
        page.evaluate("localStorage.removeItem('fixture.cancelHello')")
        page.locator("#passkey-unlock").click()
        expect(page.locator("#unlocked")).to_be_visible()
        page.reload()
        expect(page.locator("#unlocked")).to_be_visible(timeout=20000)
        expect(page.locator("#unlock-splash")).to_be_hidden()
        lock_app(page)
        expect(page.locator("#unlocked")).to_be_hidden()
        expect(page.locator("#unlock-splash")).to_be_hidden()
        expect(page.locator("#unlock-form")).to_be_visible()
        expect(page.locator("#passkey-unlock")).to_be_visible()
        page.locator("#passkey-unlock").click()
        expect(page.locator("#unlocked")).to_be_visible()
        open_settings(page)
        page.locator("#device-backup-choose").click()
        page.wait_for_function("() => JSON.parse(localStorage.getItem('fixture.deviceBackups') || '{}')['hirz-backup-1.json']", timeout=20000)
        assert json.loads(page.evaluate("localStorage.getItem('fixture.deviceBackups')"))["hirz-backup-1.json"]
        expect(page.locator("#device-backup-switch")).to_be_checked()
        page.evaluate("localStorage.setItem('fixture.cancelSaveBackup', 'true')")
        page.locator("#settings-export").click()
        expect(page.locator("#settings-export")).to_be_enabled(timeout=20000)
        assert page.evaluate("localStorage.getItem('fixture.savedBackup')") is None
        page.evaluate("localStorage.removeItem('fixture.cancelSaveBackup')")
        open_settings(page)
        page.locator("#settings-export").click()
        page.wait_for_function("() => Boolean(localStorage.getItem('fixture.savedBackup'))", timeout=20000)
        saved_backup = json.loads(page.evaluate("localStorage.getItem('fixture.savedBackup')"))
        assert saved_backup["name"].startswith("hirz-") and saved_backup["name"].endswith(".json")
        assert "records" in json.loads(saved_backup["encrypted"])
        open_settings(page)
        page.locator("#biometric-switch").uncheck()
        expect(page.locator("#biometric-switch")).not_to_be_checked()
        close_settings(page)
        log_out(page)
        expect(page).to_have_url(url + "auth.html")
        expect(page.locator("#sign-in-back")).to_be_hidden()
        page.goto(url)
        expect(page).to_have_url(url + "auth.html", timeout=20000)
    print("Windows renderer: invitation gate, full sign-in, Desktop Google credential, approval, Windows Hello and sign-out passed")


def cloud_test(browser, url):
    uid = create_google_fixture(EMAIL, "hirz-customer-fixture")
    admin_uid = create_google_fixture(OWNER_EMAIL, "hirz-owner-fixture")
    admin_binding = Request(
        "http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/accessAdmin/owner",
        json.dumps({"fields": {"uid": {"stringValue": admin_uid}}}).encode(),
        headers={"Authorization": "Bearer owner", "Content-Type": "application/json"},
        method="PATCH",
    )
    with urlopen(admin_binding, timeout=10):
        pass
    one = browser.new_context()
    two = browser.new_context()
    owner = browser.new_context()
    a, b, admin = one.new_page(), two.new_page(), owner.new_page()
    google_login(a, url, EMAIL, approved=False)

    google_login(admin, url, OWNER_EMAIL)
    expect(admin.locator("#sync").get_by_role("button", name="Manage access")).to_have_count(0)
    admin.locator("#sync").get_by_role("button", name="Back").click()
    admin.get_by_role("button", name="Manage access").click()
    admin.locator("#manage-form [name=email]").fill(EMAIL)
    admin.get_by_role("button", name="Approve email").click()
    invitation_row = admin.locator(".access-row").filter(has_text=EMAIL)
    expect(invitation_row).to_contain_text("Invitation pending")
    expect(admin.get_by_role("button", name="Revoke access")).to_be_visible()
    google_login(a, url, EMAIL)
    expect(a.locator("#unlock-splash")).to_be_hidden()
    expect(a.get_by_role("button", name="Manage access")).to_have_count(0)
    expect(a.get_by_role("button", name="Download cloud vault")).to_be_visible(timeout=20000)
    a.get_by_role("button", name="Download cloud vault").click()
    expect(a.locator("#sync .form-message")).to_contain_text("No cloud vault is saved")
    admin.get_by_role("button", name="Refresh statuses").click()
    expect(invitation_row).to_contain_text("First sign-in recorded")
    a.locator("#sync").get_by_role("button", name="Back").click()
    choose_new(a)
    a.locator("#vault-name").fill("Hirz · خزنة العمل")
    open_vault(a, create=True)
    save_record(a, "Shared baseline", username="cloud-fixture")
    a.locator("#avatar-upload").set_input_files(str(ROOT / "web/icons/icon-512.png"))
    expect(a.locator("#profile-tab-photo img")).to_have_count(1)  # Only the bottom bar of a phone shows it.
    a.wait_for_function("document.querySelector('#profile-avatar img').naturalWidth === 512")
    source_photo = a.locator("#profile-avatar img").get_attribute("src")
    incomplete = {"version": {"integerValue": "1"}, "vaultId": {"stringValue": "a" * 32}}
    cloud_header_fixture(uid, "PATCH", incomplete)
    open_sync(a)
    a.get_by_role("button", name="Link current vault").click()
    expect(a.locator("#sync .form-message")).to_have_text(
        "The cloud vault contains incomplete or unsupported encrypted data."
    )
    replace = a.get_by_role("button", name="Replace broken cloud vault")
    confirm = a.get_by_role("button", name="Confirm replacement")
    expect(replace).to_be_visible()
    replace.click()
    a.locator("#sync-replace-cancel").click()
    expect(confirm).not_to_be_visible()
    assert cloud_header_fixture(uid, "GET")["fields"] == incomplete

    replace.click()
    intact = {**incomplete, "createdAt": {"timestampValue": "2026-01-01T00:00:00Z"}}
    for field, size in (("salt", 16), ("nonce", 24), ("ciphertext", 48)):
        intact[field] = {"bytesValue": b64encode(bytes(size)).decode()}
    cloud_header_fixture(uid, "PATCH", intact)
    confirm.click()
    expect(a.locator("#sync .form-message")).to_contain_text("The cloud copy changed")
    expect(replace).not_to_be_visible()
    assert cloud_header_fixture(uid, "GET")["fields"] == intact

    cloud_header_fixture(uid, "PATCH", incomplete)
    for old in range(9):
        cloud_header_fixture(uid, "PATCH", incomplete, suffix=f"/records/{old:032x}")
    a.get_by_role("button", name="Link current vault").click()
    replace.click()
    confirm.click()
    expect(a.locator("#sync")).not_to_be_visible(timeout=25000)

    fields = cloud_header_fixture(uid, "GET")["fields"]
    assert fields["vaultId"] != incomplete["vaultId"] and "repairing" not in fields
    assert "name" not in fields and "bytesValue" in fields["nameEnvelope"]["mapValue"]["fields"]["ciphertext"]
    assert len(cloud_header_fixture(uid, "GET", suffix="/records")["documents"]) == 2
    for field in ("salt", "nonce", "ciphertext"):
        fields[field] = {"stringValue": fields[field]["bytesValue"]}
    cloud_header_fixture(uid, "PATCH", fields)
    google_login(b, url, EMAIL)
    b.get_by_role("button", name="Download cloud vault").click()
    expect(b.locator("#sync")).not_to_be_visible(timeout=15000)
    b.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=20000)
    two.set_offline(True)
    open_vault(b)
    expect(b.get_by_text("Shared baseline", exact=True)).to_be_visible(timeout=25000)
    expect(b.locator("#current-vault-name")).to_have_text("Hirz · خزنة العمل")

    expect(b.locator("#profile-avatar img")).to_have_attribute("src", source_photo)
    one.set_offline(True)
    two.set_offline(True)
    save_record(a, "Device A edit", editing=True)
    save_record(b, "Device B edit", editing=True)
    one.set_offline(False)
    sync_now(a)
    two.set_offline(False)
    sync_now(b)
    expect(b.locator("#records").get_by_text("Sync conflict", exact=True)).to_be_visible()
    open_settings(b)
    b.locator("#settings-language").select_option("ar")
    close_settings(b)
    expect(b.locator("#records").get_by_text(AR["conflict.title"], exact=True)).to_be_visible()
    b.locator("#records .record-open").filter(has_text=AR["conflict.title"]).click()
    expect(b.locator("#comparison")).to_contain_text("Device A edit")
    expect(b.locator("#comparison")).to_contain_text("Device B edit")
    b.get_by_role("button", name=AR["conflict.keepLocal"]).click()
    expect(b.locator("#compare")).not_to_be_visible()
    open_settings(b)
    b.locator("#settings-language").select_option("en")
    close_settings(b)
    sync_now(b)
    sync_now(a)
    expect(a.get_by_text("Device B edit", exact=True)).to_be_visible(timeout=15000)

    one.set_offline(True)
    open_settings(a)
    a.locator("#rename-vault").click()
    a.locator("#rename-vault-dialog [name=name]").fill("Hirz · خزنة الفريق")
    a.locator("#rename-vault-dialog .main-button").click()
    expect(a.locator("#current-vault-name")).to_have_text("Hirz · خزنة الفريق")
    close_settings(a)
    one.set_offline(False)
    expect(b.locator("#current-vault-name")).to_have_text("Hirz · خزنة الفريق", timeout=45000)
    forget_vault(b, "Hirz · خزنة الفريق")
    open_sync(b)
    b.get_by_role("button", name="Download cloud vault").click()
    expect(b.locator("#sync")).not_to_be_visible(timeout=25000)
    open_vault(b)
    expect(b.locator("#current-vault-name")).to_have_text("Hirz · خزنة الفريق")

    rotated_password = "Updated master password for both devices"
    change_vault_password(a, rotated_password)
    expect(b.locator("#unlocked")).to_be_hidden(timeout=20000)

    log_out(a)
    expect(a).to_have_url(url + "auth.html")
    expect(a.locator("#google-sign-in")).to_be_enabled()
    expect(a.locator("#email-sign-in")).to_be_visible()
    a.goto(url)
    expect(a).to_have_url(url + "auth.html", timeout=20000)
    expect(a.locator("#sign-in-back")).to_be_hidden()
    b.wait_for_function("() => localStorage.getItem('hirz.approval.demo-password-vault') !== null")
    b.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=20000)
    two.set_offline(True)
    b.wait_for_function("() => !navigator.onLine")
    b.reload(wait_until="domcontentloaded")
    expect(b.locator("#unlock-splash")).to_be_hidden()
    b.locator("#master").fill(rotated_password)
    b.locator("#unlock-submit").click()
    expect(b.locator("#unlocked")).to_be_visible(timeout=20000)
    expect(b.get_by_text("Device B edit", exact=True)).to_be_visible()
    admin.get_by_role("button", name="Revoke access").click()
    expect(admin.get_by_role("button", name="Restore access")).to_be_visible()
    expect(invitation_row).to_contain_text("First sign-in recorded")
    password_test(browser, url, admin)
    windows_sign_in_test(browser, url, admin)
    two.set_offline(False)
    expect(b.locator("#unlocked")).to_be_hidden(timeout=45000)
    # The refusal closes the vault at once and leads back to the sign-in page, which says why. The vault stays.
    expect(b).to_have_url(url + "auth.html", timeout=20000)
    expect(b.locator("#auth-error")).to_contain_text("needs an invitation")
    admin.locator("#manage-access").get_by_role("button", name="Back", exact=True).click()
    open_vault(admin, create=True)
    expect(admin.locator("#access-management")).to_be_hidden()
    lock_app(admin)
    expect(admin.locator("#access-management")).to_be_visible()

    deleting_email = "delete-fixture@example.test"
    create_google_fixture(deleting_email, "hirz-delete-fixture")
    admin.locator("#access-management").click()
    admin.locator("#manage-form [name=email]").fill(deleting_email)
    admin.get_by_role("button", name="Approve email").click()
    expect(admin.locator(".access-row").filter(has_text=deleting_email)).to_be_visible()
    with browser.new_context() as deletion:
        page = deletion.new_page()
        google_login(page, url, deleting_email)
        expect(page.get_by_role("button", name="Download cloud vault")).to_be_visible(timeout=20000)
        page.locator("#sync [data-close]").click()
        open_vault(page, create=True)
        open_settings(page)
        page.locator("#settings-delete").click()
        page.locator("#session-sheet").locator("[value=account]").check()
        page.locator("#session-sheet-submit").click()
        page.locator("#delete-account-form [name=confirm]").check()
        page.locator("#delete-account-form button[type=submit]").click()
        expect(page).to_have_url(url + "auth.html", timeout=20000)
    one.close()
    two.close()
    owner.close()
    print("Firebase: Google and email sign-in, owner invitation management, offline access, revocation, and sync passed")



def slow_storage_test(browser, url):
    """The account storage can take seconds to open right after an app update. A saved sign-in must survive that."""
    email, password = "slow-storage-fixture@example.test", "Password fixture for Hirz"
    auth = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/"
    store = "http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/"

    def send(target, body, method="POST"):
        headers = {"Authorization": "Bearer owner", "Content-Type": "application/json"}
        with urlopen(Request(target, json.dumps(body).encode(), headers, method=method), timeout=10) as response:
            return json.load(response)

    account = send(auth + "accounts:signUp?key=demo-api-key", {"email": email, "password": password})
    send(auth + "projects/demo-password-vault/accounts:update", {"localId": account["localId"], "emailVerified": True})
    send(store + f"invitations/{email}", {"fields": {
        "active": {"booleanValue": True}, "updatedAt": {"timestampValue": "2026-01-01T00:00:00Z"}}}, "PATCH")

    # The database answers after seven seconds, on the first start only or on every start.
    # Firebase tries twice for 2.5 seconds, so a shorter wait would not show the problem.
    slow = """always => {
        const open = IDBFactory.prototype.open;
        const starts = Number(sessionStorage.getItem('fixture.starts') || 0) + 1;
        sessionStorage.setItem('fixture.starts', starts);
        const events = ['success', 'error', 'upgradeneeded', 'blocked'];
        let ready;
        IDBFactory.prototype.open = function (name, ...rest) {
            if (name !== 'firebaseLocalStorageDb') return open.call(this, name, ...rest);
            ready ??= new Promise(resolve => setTimeout(resolve, always || starts === 1 ? 7000 : 0));
            const answer = new EventTarget();
            for (const type of events) answer.addEventListener(type, event => answer['on' + type]?.(event));
            void ready.then(() => {
                const request = open.call(this, name, ...rest);
                for (const type of events) request.addEventListener(type, () => {
                    if (type !== 'error') answer.result = request.result;
                    answer.error = type === 'error' ? request.error : null;
                    answer.transaction = request.transaction;
                    answer.dispatchEvent(new Event(type));
                });
            });
            return answer;
        };
    }"""

    def start(context, *, always):
        page = context.new_page()
        page.add_init_script(f"({slow})({json.dumps(always)})")
        page.goto(url)
        return page

    with browser.new_context(service_workers="block") as context:
        page = context.new_page()
        page.goto(url + "auth.html")
        form = page.locator("#email-sign-in")
        form.locator("[name=email]").fill(email)
        form.locator("[name=password]").fill(password)
        form.get_by_role("button", name="Sign in", exact=True).click()
        expect(page).to_have_url(url, timeout=20000)
        open_vault(page, create=True)
        page.close()

        page = start(context, always=False)
        page.wait_for_timeout(3000)
        expect(page).to_have_url(url)  # Still looking for the account. Its vault can open meanwhile.
        expect(page.locator("#unlock-form")).to_be_visible()
        page.wait_for_function("() => sessionStorage.getItem('fixture.starts') === '2'", timeout=30000)
        # Only the answer of the server gives these their use.
        page.wait_for_function("""() => {
            const more = document.getElementById('vault-more');
            return document.getElementById('lock-logout')?.checkVisibility() && more.checkVisibility() && !more.inert;
        }""", timeout=30000)
        page.wait_for_timeout(1000)
        expect(page).to_have_url(url)
        expect(page.locator("#unlock-form")).to_be_visible()
        assert page.evaluate("sessionStorage.getItem('fixture.starts')") == "2"
        page.close()

        # Storage that stays slow must not start the app over and over.
        page = start(context, always=True)
        expect(page).to_have_url(url + "auth.html", timeout=40000)
        page.wait_for_timeout(1000)
        # Two starts of the app, then the sign-in page.
        assert page.evaluate("sessionStorage.getItem('fixture.starts')") == "3"
        page.close()

        # After signing out there is nothing to find, so the app asks at once.
        page = context.new_page()
        page.goto(url)
        open_vault(page)
        log_out(page)
        expect(page).to_have_url(url + "auth.html", timeout=20000)
        page.close()
        page = start(context, always=False)
        expect(page).to_have_url(url + "auth.html", timeout=30000)
        assert page.evaluate("sessionStorage.getItem('fixture.starts')") == "2"  # The app and the sign-in page, once each.
    print("Slow storage: a saved sign-in is found again, without restarts in a loop or after signing out")


def workspace_test(browser, url):
    context = browser.new_context(viewport={"width": 390, "height": 844}, accept_downloads=True,
                                  permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script("""window.cspViolations = [];
        addEventListener('securitypolicyviolation', e => cspViolations.push(e.violatedDirective));""")
    page.goto(url)
    open_vault(page, create=True)
    nav = page.locator(".workspace-nav")
    browse = nav.get_by_role("button", name="Browse", exact=True)
    home = nav.get_by_role("button", name="Home", exact=True)
    expect(home).to_have_css("color", "rgb(18, 87, 153)")
    expect(home).to_have_css("background-color", "rgba(0, 0, 0, 0)")
    expect(browse).to_have_css("color", "rgb(94, 109, 123)")
    expect(page.locator(".app-bar")).to_be_visible()
    expect(page.locator("#workspace-title-bar")).to_be_hidden()
    search_bounds = page.locator("#search").bounding_box()
    assert search_bounds["height"] < 40
    shown = "(buttons) => buttons.filter(button => button.getClientRects().length).map(button => button.id)"
    buttons = page.locator(".app-bar .top-actions button")
    assert buttons.evaluate_all(shown) == ["notifications-open"]  # The others come with the first item.
    page.locator("#notifications-open").click()
    expect(page.locator("#notifications-view")).to_be_visible()
    expect(page.locator("#notifications-empty")).to_contain_text("No notifications to show")
    page.locator("#notifications-back").click()
    expect(page.locator("#workspace-records")).to_be_visible()

    browse.click()
    expect(browse).to_be_focused()
    page.keyboard.press("Escape")
    page.evaluate("window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus'))")
    expect(browse).not_to_be_focused()
    expect(browse).to_have_attribute("aria-current", "page")

    # WebViews may restore focus after the foreground event and mark it focus-visible.
    cdp = context.new_cdp_session(page)
    cdp.send("DOM.enable")
    cdp.send("CSS.enable")
    root_id = cdp.send("DOM.getDocument")["root"]["nodeId"]
    targets = cdp.send("DOM.querySelectorAll", {
        "nodeId": root_id, "selector": '[data-tab="browse"], #browse-panel .collection-card:first-child',
    })["nodeIds"]
    assert len(targets) == 2
    for node_id, target in zip(targets, [browse, page.locator("#browse-panel .collection-card").first]):
        target.focus()
        cdp.send("CSS.forcePseudoState", {"nodeId": node_id, "forcedPseudoClasses": ["focus", "focus-visible"]})
        expect(target).to_have_css("outline-style", "none")
        cdp.send("CSS.forcePseudoState", {"nodeId": node_id, "forcedPseudoClasses": []})
    cdp.detach()
    home.focus()
    page.keyboard.press("Tab")
    expect(browse).to_be_focused()
    expect(browse).to_have_css("outline-style", "none")
    assert browse.evaluate("el => getComputedStyle(el, '::after').height") == "2px"
    expect(page.locator("#shared-empty-import")).to_be_hidden()
    expect(page.locator(".app-bar")).to_be_hidden()
    expect(page.locator("#vault-header-bar")).to_be_hidden()
    for section in ("Passwords", "Passkeys", "Secure Notes", "Credit Cards", "Contact Info",
                    "Documents", "Shared Items", "Folders", "Trash"):
        page.locator("#browse-panel").get_by_role("button", name=section, exact=True).click()
        expect(page.locator("#workspace-heading")).to_have_text(section)
        expect(page.locator(".app-bar, #vault-header-bar, .list-meta").filter(visible=True)).to_have_count(0)
        expect(page.locator("#search")).to_have_attribute("placeholder", "Search")
        expect(page.locator(".records-content")).to_have_css("background-color", "rgb(255, 255, 255)")
        panel = page.locator(".records-content").bounding_box()
        assert abs(panel["y"] + panel["height"] - page.locator("#sidebar").bounding_box()["y"]) <= 1
        expect(page.locator("#section-options, #add").filter(visible=True)).to_have_count(0)  # The empty page has its own buttons.
        if section == "Documents":
            expect(page.locator("#documents-empty-add")).to_have_css("background-color", "rgb(17, 17, 17)")
            page.locator("#documents-empty-add").click()
            expect(page.locator("#choose-document")).to_be_visible()
            page.locator("#choose-document [data-close]").click()
        page.locator("#browse-back").click()
    home.click()

    def add_item(title, kind, **values):
        page.locator("#add:visible, #empty-add:visible, #folder-empty-add:visible").click()
        if kind != "folder":
            page.locator(f".sheet-action[data-create-item={kind}]").click()
        editor = page.locator("#editor")
        expect(editor.locator("[name=type]")).to_have_value(kind)
        expect(editor.locator(".editor-organization")).to_have_count(0)
        editor.locator("[name=title]").fill(title)
        website = values.pop("extra_website", None)
        for key, value in values.items():
            if key == "totp":
                editor.locator("#editor-add-totp").click()
            editor.locator(f"[name={key}]").fill(value)
        if website:
            editor.locator("#editor-add-website").click()
            editor.locator("[name=extraWebsite]").fill(website)
        if "password" in values:
            field = editor.locator("#editor-password")
            toggle = editor.locator("#editor-reveal")
            expect(field).to_have_attribute("type", "password")
            toggle.click()
            expect(field).to_have_attribute("type", "text")
            expect(toggle).to_have_accessible_name("Hide")
            toggle.click()
            expect(field).to_have_attribute("type", "password")
        editor.get_by_role("button", name="Save account").click()
        expect(editor).to_be_hidden()
        expect(page.locator("#vault-empty")).to_be_hidden()  # The list has the new item.

    page.locator("#add:visible, #empty-add:visible").click()
    expect(page.locator("#create-item .sheet-group button")).to_have_text(
        ["Password", "Secure Note", "Credit Card", "Contact Info", "Document", "Receive shared item"]
    )
    page.locator("#create-item [data-close]").click()
    nav.get_by_role("button", name="Browse", exact=True).click()
    page.get_by_role("button", name="Folders", exact=True).click()
    for control in page.get_by_role("button", name="Add item", exact=True).all():
        expect(control).to_have_text("")
        expect(control.locator(".icon-add-card")).to_be_visible()
    add_item("Wander folder", "folder")
    expect(page.locator(".folder-item-count")).to_have_text("0 items")
    nav.get_by_role("button", name="Home", exact=True).click()
    page.locator("#add:visible, #empty-add:visible").click()
    page.locator(".sheet-action[data-create-item=document]").click()
    expect(page.locator("#choose-document button[data-document-type]")).to_have_text(
        ["ID card", "Driver’s license", "Passport", "Contract", "Other document"]
    )
    page.locator("[data-document-type=passport]").click()
    expect(page.locator("#editor-title")).to_have_text("Add Passport")
    assert page.locator("#editor-other-note").evaluate("""note =>
        Boolean(note.compareDocumentPosition(document.querySelector('#editor-document-details')) &
                Node.DOCUMENT_POSITION_FOLLOWING)""")
    page.locator("#editor [name=title]").fill("Travel passport")
    page.locator("#editor-document-details summary").click()
    page.locator("#editor [name=documentNumber]").fill("P-EXAMPLE")
    expect(page.locator('[name=reminderDaysBefore] option[value="30"]')).to_have_text("30 days before")
    page.locator("#editor-document-details summary").click()
    page.locator("#editor-set-reminder").click()
    calendar = page.locator("#reminder-calendar")
    expect(calendar).to_be_visible()
    today = calendar.locator('[aria-current="date"]')
    today_label = today.get_attribute("aria-label")
    page.locator("#calendar-next").click()
    expect(today).to_have_count(0)
    page.locator("#calendar-prev").click()
    expect(today).to_have_attribute("aria-label", today_label)
    calendar.get_by_role("button", name="Cancel", exact=True).click()
    expect(page.locator("#editor-reminder-summary")).to_be_hidden()
    page.locator("#editor-set-reminder").click()
    page.locator("#calendar-confirm").click()
    expect(page.locator("#editor-reminder-summary")).to_be_visible()
    page.locator("#editor #editor-save").click()
    expect(page.locator("#editor")).to_be_hidden()
    expect(page.locator("#records").get_by_text("Travel passport")).to_be_visible()
    assert buttons.evaluate_all(shown) == ["cloud", "notifications-open", "home-options", "add"]
    expect(page.locator("#cloud")).to_have_css("background-color", "rgba(0, 0, 0, 0)")
    page.locator("#home-options").click()
    expect(page.locator("#collection-sort-title")).to_contain_text("↑")
    expect(page.locator("#collection-sync")).to_have_text("Sync data")
    page.keyboard.press("Escape")
    nav.get_by_role("button", name="Browse", exact=True).click()
    page.get_by_role("button", name="Documents", exact=True).click()
    expect(page.locator("#section-options, #add").filter(visible=True)).to_have_count(2)
    expect(page.locator("#documents-reminders")).to_contain_text("Travel passport · Reminder due")
    page.locator("#records").get_by_text("Travel passport", exact=True).click()
    expect(page.locator("#note-view-title")).to_have_text("Travel passport")
    expect(page.locator("#password-view-fields")).not_to_contain_text("P-EXAMPLE")
    page.locator("#password-view-fields").get_by_role("button", name="Show", exact=True).click()
    expect(page.locator("#password-view-fields")).to_contain_text("P-EXAMPLE")
    page.locator("#note-back").click()
    page.locator("#browse-back").click()
    page.get_by_role("button", name="Contact Info", exact=True).click()
    expect(page.locator("#contact-empty")).to_contain_text("Fill online forms in one go")
    page.locator("#contact-empty-add").click()
    expect(page.locator("#editor-title")).to_have_text("Add Contact Info")
    page.locator("#editor [name=title]").fill("Contact fixture")
    page.locator("#editor [name=fullName]").fill("Private Original")
    page.locator("#editor-generate-identity").click()
    expect(page.locator("#editor [name=fullName]")).not_to_have_value("Private Original")
    expect(page.locator("#editor [name=email]")).to_have_value(re.compile(r"@example\.invalid$"))
    expect(page.locator("#editor [name=phone]")).to_have_value(re.compile(r"555-01\d\d$"))
    page.locator("#editor [name=fullName]").fill("Example Person")
    page.locator("#editor [name=city]").fill("Amman")
    page.locator("#editor [name=country]").select_option("Jordan")
    def add_field(kind, name):
        page.locator("#editor-add-field").click()
        expect(page.locator("#custom-field-types button[data-custom-type]")).to_have_text(["Text", "Hidden text", "Date"])
        page.locator(f"[data-custom-type={kind}]").click()
        field_name = page.locator("#custom-field-form [name=label]")
        expect(field_name).to_be_focused()
        expect(page.locator("#custom-field-save")).to_be_disabled()
        field_name.fill(name)
        page.locator("#custom-field-save").click()
        row = page.locator(".editor-custom-row").last
        expect(row).to_be_visible()
        assert not row.evaluate("(field) => field.matches(':focus-within')")
        expect(page.locator("#custom-field-name")).to_be_hidden()
        expect(row.locator("input")).to_have_attribute("readonly", "")
        row.locator(".custom-field-value").click()
        assert not row.evaluate("(field) => field.matches(':focus-within')")
        expect(row.locator("input")).to_have_attribute("readonly", "")
        return row

    def rename_field(row, label, existing_value):
        # Seed a stored value independent of the rename dialog.
        value = row.locator("input")
        value.evaluate("(input, fixture) => { input.value = fixture; }", existing_value)
        row.get_by_role("button", name="Field options").click()
        expect(page.locator("#custom-field-menu .field-sheet-options button")).to_have_text(["Edit Field Name", "Delete"])
        page.locator("#custom-field-rename").click()
        expect(page.locator("#custom-field-form [name=value]")).to_have_count(0)
        page.locator("#custom-field-form [name=label]").fill(label)
        page.locator("#custom-field-save").click()
        expect(row.locator(".custom-field-caption")).to_have_text(label)
        expect(value).to_have_value(existing_value)
        return value

    text_row = add_field("text", "Reference")
    text_field = rename_field(text_row, "Reference code", "private-reference-fixture")
    expect(text_field).to_have_attribute("readonly", "")
    text_row.locator(".custom-field-value").click()
    expect(text_field).not_to_be_focused()
    hidden = add_field("hidden", "Private key")
    hidden_value = rename_field(hidden, "Private token", "secret-fixture")
    expect(hidden_value).to_have_attribute("type", "password")
    hidden.get_by_role("button", name="Show", exact=True).click()
    expect(hidden_value).to_have_attribute("type", "text")
    hidden.get_by_role("button", name="Hide", exact=True).click()
    expect(hidden_value).to_have_attribute("type", "password")
    date = add_field("date", "Review date")
    rename_field(date, "Review by", "2030-08-07")
    add_field("text", "Delete fixture").get_by_role("button", name="Field options").click()
    page.locator("#custom-field-delete").click()
    expect(page.locator(".editor-custom-row")).to_have_count(3)
    with page.expect_file_chooser() as contact_attachment:
        page.locator("#editor-attach-file").click()
    contact_attachment.value.set_files({
        "name": "contact-fixture.txt", "mimeType": "text/plain", "buffer": b"private-contact-bytes",
    })
    page.locator("#editor #editor-save").click()
    expect(page.locator("#editor")).to_be_hidden()
    expect(page.locator("#section-options, #add").filter(visible=True)).to_have_count(2)
    page.locator("#records .more-item").click()
    page.get_by_role("button", name="Copy Full Name", exact=True).click()
    expect(page.locator("#notice")).to_contain_text("Copied")
    assert page.evaluate("navigator.clipboard.readText()") == "Example Person"
    page.locator("#records").get_by_text("Contact fixture", exact=True).click()
    expect(page.locator("#note-view")).to_contain_text("Amman")
    page.locator("#note-back").click()
    page.locator("#records .more-item").click()
    page.locator("#item-view").get_by_role("button", name="Edit", exact=True).click()
    expect(page.locator("#editor-title")).to_have_text("Add Contact Info")
    expect(page.locator("#editor [name=country]")).to_have_value("Jordan")
    expect(page.locator("#editor [name=customValue]").nth(0)).to_have_value("private-reference-fixture")
    expect(page.locator("#editor [name=customValue]").nth(1)).to_have_attribute("type", "password")
    expect(page.get_by_label("Review by", exact=True)).to_have_value("2030-08-07")
    expect(page.get_by_label("Review by", exact=True)).to_have_attribute("type", "date")
    page.locator("#editor [data-close]").click()
    original = page.locator("#records .record-open").get_attribute("data-record-id")
    page.locator("#records .more-item").click()
    contact_groups = page.locator("#item-view .sheet-group")
    for index, labels in enumerate((["Copy Full Name"], ["Move"], ["Edit", "Duplicate"],
                                    ["Share", "Manage Access"], ["Attach File"], ["Move to Trash"])):
        expect(contact_groups.nth(index).get_by_role("button")).to_have_text(labels)
    page.get_by_role("button", name="Duplicate", exact=True).click()
    expect(page.locator("#notice")).to_have_text("Contact duplicated.")
    contacts = page.locator("#records .record-open")
    expect(contacts).to_have_count(2)
    duplicate = page.locator(f'#records .record-open:not([data-record-id="{original}"])')
    duplicate.click()
    expect(page.locator("#note-view")).to_contain_text("Example Person")
    with page.expect_download() as downloaded:
        page.get_by_role("button", name="Decrypt & download: contact-fixture.txt", exact=True).click()
    assert downloaded.value.path().read_bytes() == b"private-contact-bytes"
    page.locator("#note-back").click()
    nav.get_by_role("button", name="Home", exact=True).click()
    expect(page.locator("#records").get_by_text("Wander folder", exact=True)).to_have_count(0)
    add_item("Private note", "note", notes="the fixture note body")
    add_item("Travel card", "card", cardholder="Example Cardholder", cardNumber="4111111111111111",
             expiry="11/29", cardCode="123", cardPin="0391")
    card = page.locator("#records article").filter(has_text="Travel card")
    card.locator(".record-open").click()
    expect(page.locator("#note-view-title")).to_have_text("Travel card")
    fields = page.locator("#password-view-fields")
    expect(fields).to_contain_text("•••• 1111")
    expect(fields).not_to_contain_text("0391")
    pin = fields.locator(".item-field").filter(has=page.get_by_text("PIN", exact=True))
    pin.get_by_role("button", name="Show", exact=True).click()
    expect(pin).to_contain_text("0391")
    pin.get_by_role("button", name="Hide", exact=True).click()
    expect(pin).not_to_contain_text("0391")
    hold(pin.locator("p"))
    wait_until(page, "async () => (await navigator.clipboard.readText()) === '0391'")
    page.locator("#note-back").click()
    card.locator(".more-item").click()
    expect(page.locator("#item-view-title")).to_have_text("Travel card")
    expect(page.locator("#item-view")).to_contain_text("•••• 1111")
    expect(page.locator("#item-view")).not_to_contain_text("4111111111111111")
    card_groups = page.locator("#item-view .sheet-group")
    expect(card_groups).to_have_count(6)
    card_actions = ["Copy Cardholder Name", "Copy Card Number", "Copy Expiration Date", "Copy CVV", "Copy PIN", "Copy ZIP or Postal Code"]
    expect(card_groups.nth(0).locator("button")).to_have_text(card_actions)
    for index, actions in enumerate((["Move", "Remove from Folder"], ["Edit"], ["Share", "Manage Access"],
                                     ["Attach File"], ["Move to Trash"]), start=1):
        expect(card_groups.nth(index).locator("button")).to_have_text(actions)
    page.get_by_role("button", name=card_actions[-1], exact=True).click()
    expect(page.locator("#notice")).to_have_text("This card field is empty.")
    card.locator(".more-item").click()
    page.get_by_role("button", name="Edit", exact=True).click()
    expect(page.locator("#editor-card-nfc")).to_be_hidden()
    expiry = page.locator("#editor [name=expiry]")
    expiry.fill("")
    expiry.press_sequentially("11")
    expect(expiry).to_have_value("11/")
    expiry.press_sequentially("29")
    expiry.press_sequentially("55")
    expect(expiry).to_have_value("11/29")
    page.locator("[data-reveal-field=cardCode]").click()
    expect(page.locator("#editor [name=cardCode]")).to_have_attribute("type", "text")
    expect(page.locator("#editor [name=cardPin]")).to_have_attribute("type", "password")
    page.locator("#editor [name=cardPostal]").fill("03103")
    page.locator("#editor #editor-save").click()
    expect(page.locator("#editor")).to_be_hidden()
    page.clock.install()
    for label, value in zip(card_actions, ["Example Cardholder", "4111111111111111", "11/29", "123", "0391", "03103"]):
        card.locator(".more-item").click()
        page.get_by_role("button", name=label, exact=True).click()
        wait_until(page, "async value => (await navigator.clipboard.readText()) === value", arg=value)
    page.clock.fast_forward(15_100)
    wait_until(page, "async () => (await navigator.clipboard.readText()) === ''")
    add_item("Weak site one", "password", password="password123", totp="JBSWY3DPEHPK3PXP", url="www.amazon.com", extra_website="https://extra.example.test/")
    add_item("Weak site two", "password", password="password123")
    account = page.locator("#records article").filter(has_text="Weak site one")
    page.locator("#search").fill("extra.example.test")
    expect(page.locator("#records article")).to_have_count(1)
    page.locator("#search").clear()
    account.locator(".record-open").click()
    expect(page.locator("#note-view")).to_have_attribute("data-site-tone", "amber")
    amazon = page.locator("#note-view").get_by_role("link", name="www.amazon.com")
    expect(amazon).to_have_attribute("href", "https://www.amazon.com/")
    expect(amazon).to_have_attribute("target", "_blank")
    expect(page.locator("#note-view").get_by_role("link", name="https://extra.example.test/")).to_have_attribute("href", "https://extra.example.test/")
    expect(page.locator("#password-view-fields")).not_to_contain_text("password123")
    fields.locator(".item-field").filter(has=page.get_by_text("Password", exact=True)).get_by_role("button", name="Show", exact=True).click()
    expect(page.locator("#password-view-fields")).to_contain_text("password123")
    expect(fields.locator(".totp-value")).to_have_text("••••••")
    expect(fields.get_by_role("button", name="Copy Verification code")).to_have_count(0)
    hold(amazon)
    wait_until(page, "async () => (await navigator.clipboard.readText()) === 'https://www.amazon.com'")
    assert len(context.pages) == 1
    expect(page.locator("#password-view-fields")).to_contain_text("Weak")
    page.locator("#note-more").click()
    password_groups = page.locator("#item-view .sheet-group")
    for index, labels in enumerate((["Launch Website", "Copy Email or Username", "Copy Password", "Copy Note"],
                                    ["Move", "Remove from Folder"], ["Edit"], ["Share", "Manage Access"],
                                    ["Attach File", "View Password History"], ["Move to Trash"])):
        expect(password_groups.nth(index).locator(".sheet-action")).to_have_text(labels)
    page.locator("#item-view").get_by_role("button", name="Close", exact=True).click()
    page.locator("#note-back").click()
    note = page.locator("#records article").filter(has_text="Private note")
    hold(note.locator(".record-open"))
    expect(page.locator("#note-view")).to_be_hidden()
    expect(page.locator("#select-count")).to_have_text("1 Selected")
    expect(note.locator(".record-check input")).to_be_checked()
    assert page.evaluate("navigator.clipboard.readText()") != "the fixture note body"
    page.locator("#select-close").click()
    note.locator(".record-open").click()
    expect(page.locator("#note-view-title")).to_have_text("Private note")
    expect(page.locator("#password-view-fields .password-view-card p")).to_have_text("the fixture note body")
    expect(page.locator("#workspace-records")).to_be_hidden()
    expect(nav).to_be_in_viewport()
    page.locator("#note-edit").click()
    expect(page.locator("#editor-title")).to_have_text("Edit Secure Note")
    expect(page.locator("#editor-favorite-field")).to_have_count(0)
    expect(page.locator("#editor-note-caption")).to_have_text("Secure Note")
    textarea = page.locator("#editor [name=notes]")
    initial_height = textarea.bounding_box()["height"]
    long_note = "ملاحظة طويلة باللغة العربية\n" + "A long line with enough words to wrap. " * 70 + "\n"
    textarea.fill(long_note)
    assert textarea.bounding_box()["height"] > initial_height * 3
    assert textarea.evaluate("el => el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).direction === 'rtl'")
    expect(textarea).to_have_css("resize", "none")
    page.locator("#editor #editor-save").click()
    expect(page.locator("#password-view-fields .password-view-card p")).to_contain_text("ملاحظة طويلة")
    page.locator("#note-edit").click()
    expect(textarea).to_have_value(long_note)
    assert textarea.bounding_box()["height"] > initial_height * 3
    textarea.fill("the updated fixture note body")
    assert textarea.bounding_box()["height"] == initial_height
    page.locator("#editor").get_by_role("button", name="Save account").click()
    expect(page.locator("#password-view-fields .password-view-card p")).to_have_text("the updated fixture note body")
    page.locator("#note-more").click()
    note_groups = page.locator("#item-view .sheet-group")
    expect(note_groups).to_have_count(6)
    for index, actions in enumerate((["Copy Note"], ["Move", "Remove from Folder"], ["Edit"], ["Share", "Manage Access"],
                                     ["Attach File"], ["Move to Trash"])):
        expect(note_groups.nth(index).locator("button")).to_have_text(actions)
    expect(page.locator("#item-view .sheet-close .icon-menu-close")).to_have_css("background-color", "rgb(27, 42, 55)")
    page.locator("#item-view").get_by_role("button", name="Close", exact=True).click()
    page.locator("#note-view").get_by_role("button", name="Back", exact=True).click()
    expect(note.locator(".record-open")).to_be_focused()
    expect(note.get_by_role("button", name="Edit")).to_have_count(0)
    note.locator(".more-item").click()
    page.locator("#item-view").get_by_role("button", name="Edit", exact=True).click()
    form = page.locator("#record-form")
    form.get_by_role("button", name="Save account").click()
    expect(page.locator("#records .letter-divider")).to_have_text(["C", "P", "T", "W"])

    note.locator(".more-item").click()
    sheet = page.locator("#item-view")
    previous_tile = note.element_handle()
    sheet.get_by_role("button", name="Move", exact=True).click()
    page.locator("#folder-choices").get_by_role("button", name="Wander folder", exact=True).click()
    page.wait_for_function("tile => !tile.isConnected", arg=previous_tile)
    expect(nav).to_be_in_viewport()
    nav.get_by_role("button", name="Browse", exact=True).click()
    expect(page.locator("#browse-panel .collection-card")).to_have_count(9)
    expect(page.locator("#browse-panel").get_by_role("button", name="Passkeys", exact=True)).to_be_enabled()
    expect(page.locator("#browse-panel").get_by_role("button", name="Shared Items", exact=True)).to_be_enabled()
    expect(page.locator("#browse-panel small")).to_have_count(0)
    page.get_by_role("button", name="Shared Items", exact=True).click()
    expect(page.locator("#shared-empty")).to_be_visible()
    expect(page.locator("#shared-empty")).to_contain_text("Securely share items")
    page.get_by_role("button", name="Back", exact=True).click()
    page.get_by_role("button", name="Folders", exact=True).click()
    expect(page.locator(".folder-item-count")).to_have_text("1 item")
    expect(page.locator(".letter-divider")).to_have_text("W")
    expect(page.locator(".type-folder .icon")).to_have_css("background-image", re.compile(r"/folder-list\.svg"))
    page.locator("#records .more-item").click()
    expect(page.locator("#item-view .sheet-action")).to_have_text(["Rename", "Delete"])
    expect(page.locator("#item-view")).to_contain_text("1 item")
    page.locator("#item-view .sheet-close").click()
    page.locator("#section-options").click()
    page.locator("#collection-sort-used").click()
    expect(page.locator(".letter-divider")).to_have_count(0)
    page.locator("#section-options").click()
    page.locator("#collection-sort-title").click()
    expect(page.locator(".letter-divider")).to_have_text("W")
    page.locator("#section-options").click()
    page.locator("#collection-select").click()
    page.locator("#select-all").click()
    expect(page.locator("#records .record-check input")).to_be_checked()
    expect(page.locator("#select-count")).to_have_text("1 Selected")
    expect(page.locator("#select-share")).to_be_hidden()
    page.locator("#select-close").click()
    page.locator("#records .record-open").filter(has_text="Wander folder").click()
    expect(page.locator("#records")).to_contain_text("Private note")
    expect(page.locator("#records")).not_to_contain_text("Travel card")
    page.locator("#records .more-item").click()
    page.get_by_role("button", name="Move to Trash", exact=True).click()
    page.locator("#remove button.danger").click()
    expect(page.locator("#records")).not_to_contain_text("Private note")
    back = page.get_by_role("button", name="Back", exact=True)
    back.click()
    expect(page.locator("#records .record-open").filter(has_text="Wander folder")).to_be_visible()
    expect(page.locator(".folder-item-count")).to_have_text("0 items")
    back.click()
    expect(page.locator("#workspace-records")).to_be_hidden()
    page.get_by_role("button", name="Trash", exact=True).click()
    expect(page.locator("#records")).to_contain_text("Private note")
    expect(page.locator(".letter-divider")).to_have_text("P")
    page.locator("#section-options").click()
    expect(page.locator("#trash-empty-btn")).to_be_visible()
    page.mouse.click(20, 20)
    expect(page.locator("#collection-options")).to_be_hidden()
    page.locator("#records .more-item").click()
    expect(page.locator("#trash-empty")).to_be_hidden()
    page.get_by_role("button", name="Restore", exact=True).click()
    expect(page.locator("#records")).not_to_contain_text("Private note")
    expect(page.locator("#trash-empty h3")).to_have_text(EN["item.trashEmpty"])
    expect(page.locator("#trash-empty p")).to_have_text(EN["item.trashHelp"])
    back.click()
    expect(page.locator("#trash-empty")).to_be_hidden()
    page.get_by_role("button", name="Credit Cards", exact=True).click()
    expect(page.locator("#records")).to_contain_text("Travel card")
    expect(page.locator("#records")).not_to_contain_text("4111111111111111")

    nav.get_by_role("button", name="Tools", exact=True).click()
    expect(page.locator("#tools-panel .collection-card")).to_have_count(5)
    masking = page.locator("#tools-panel .collection-card").filter(has_text=EN["tool.masking"])
    expect(masking).to_be_disabled()
    expect(masking.locator("small")).to_have_text(EN["tool.soon"])
    expect(page.locator("#tools-panel small")).to_have_count(1)
    masking.click(force=True)
    expect(page.locator("dialog[open]")).to_have_count(0)
    page.get_by_role("button", name="Emergency Access", exact=True).click()
    page.locator("#emergency-form [name=title]").fill("Trusted Ally")
    page.locator("#emergency-form [name=contactEmail]").fill("ally@example.test")
    page.locator("#emergency-form button[type=submit]").click()
    expect(page.locator("#emergency-contacts-list")).to_contain_text("ally@example.test")
    page.locator("#tool-emergency [data-close]").click()
    page.get_by_role("button", name="Password Health", exact=True).click()
    expect(page.locator("#health-results")).to_contain_text("Weak site one")
    expect(page.locator("#health-results")).to_contain_text("Reused")
    expect(page.locator("#health-results")).not_to_contain_text("password123")
    page.locator("#password-health [data-close]").click()
    page.get_by_role("button", name="Password Generator", exact=True).click()
    expect(page.locator("#generator-result")).to_have_text(re.compile(".{20}"))
    page.locator("[data-generator-mode=words]").click()
    expect(page.locator("#generator-result")).to_have_text(re.compile(r"^[A-Za-z]+(?:-[A-Za-z]+){3}$"))
    page.locator("#tool-generator select[name=separator]").select_option(label="Comma")
    expect(page.locator("#generator-result")).to_have_text(re.compile(r"^[A-Za-z]+(?:,[A-Za-z]+){3}$"))
    page.locator("#generator-regenerate").click()
    page.wait_for_function("""() => Object.keys(localStorage).some(key =>
        key.startsWith('hirz.generator-history.') && JSON.parse(localStorage.getItem(key)).length >= 2)""")
    page.locator("#generator-history-open").click()
    entries = page.locator(".generated-history-row")
    expect(entries).to_have_count(2)
    expect(entries.first.locator(".generated-history-value")).to_have_text("•" * 20)
    expect(entries.first).to_contain_text("Web")
    page.locator("#generator-history-more").click()
    expect(page.locator("#generator-history-options .sheet-action")).to_have_text(["Show all passwords", "Clear history"])
    page.locator("#generator-history-reveal").click()
    expect(entries.first.locator(".generated-history-value")).not_to_have_text("•" * 20)
    latest = entries.first.locator(".generated-history-value").inner_text()
    assert not page.evaluate("value => Object.values(localStorage).some(entry => entry.includes(value))", latest)
    entries.first.get_by_role("button", name="Remove password from history").click()
    expect(entries).to_have_count(1)
    page.locator("#generator-history-more").click()
    page.locator("#generator-history-clear").click()
    page.locator("#generator-history-confirm-clear").click()
    expect(page.locator("#generator-history-empty")).to_be_visible()
    page.locator("#generator-history [data-close]").click()
    page.locator("#tool-generator [data-close]").click()

    nav.get_by_role("button", name="Profile", exact=True).click()
    page.locator("#avatar-upload").set_input_files(str(ROOT / "web/icons/icon-512.png"))
    expect(page.locator("#profile-avatar img")).to_be_visible()
    page.wait_for_function("document.querySelector('#profile-avatar img').naturalWidth === 512")
    lock_app(page)
    expect(page.locator("#lock-avatar img")).to_be_visible()
    open_vault(page)
    nav.get_by_role("button", name="Profile", exact=True).click()
    expect(page.locator("#profile-tab-photo img")).to_be_visible()
    page.locator("#profile-edit-photo").click()
    expect(page.locator("#profile-image-sheet")).to_be_visible()
    expect(page.locator("#profile-edit-cover")).to_have_count(0)
    expect(page.locator("#vault-header-bar")).to_be_hidden()
    expect(page.locator("#workspace-title-bar")).to_be_hidden()
    page.locator("#profile-remove-image").click()
    expect(page.locator("#header-avatar img")).to_have_count(0)
    page.locator("#profile-settings").click()
    expect(page.locator("#biometric-switch")).to_be_visible()
    expect(page.locator("#passkey-description, #passkey-status")).to_have_count(0)
    expect(page.locator("#security-settings")).not_to_contain_text("Coming soon")
    expect(page.locator("#mfa-switch")).to_be_visible()
    expect(page.locator("#hide-identifiers")).to_be_visible()
    page.locator("#hide-identifiers").check()
    expect(page.locator("#hide-identifiers")).to_be_checked()
    page.locator("#hide-identifiers").uncheck()
    expect(page.locator("#site-icons")).to_be_visible()
    page.locator("#autolock-minutes").select_option("1")
    page.locator("#clipboard-seconds").select_option("30")
    expect(page.locator("#allow-screenshots")).to_be_disabled()
    page.locator("#settings-language").select_option("ar")
    expect(page.locator("html")).to_have_attribute("dir", "rtl")
    expect(page.locator("#security-title")).to_have_text("الإعدادات")
    page.locator("#settings-language").select_option("en")
    with page.expect_download() as result:
        page.locator("#settings-export").click()
    snapshot = result.value.path().read_text()
    assert all(secret not in snapshot for secret in ["the updated fixture note body", "4111111111111111", "P-EXAMPLE", "Example Person",
                                                    "Example Cardholder", "private-reference-fixture", "example.invalid"])

    open_settings(page)
    page.locator("#settings-import").click()
    page.locator("#import-passwords-file").set_input_files({
        "name": "workspace.json", "mimeType": "application/json", "buffer": snapshot.encode(),
    })
    page.locator("#import-backup-password").fill(MASTER)
    page.locator("#import-confirm-btn").click()
    expect(page.locator("#import-passwords-dialog")).to_be_hidden()
    close_settings(page)
    nav.get_by_role("button", name="Home", exact=True).click()
    expect(page.locator("#records .record-name").filter(has_text="Travel card")).to_have_count(2)

    # Search by notes (two copies exist after backup merge import)
    page.locator("#search").fill("the updated fixture note body")
    expect(page.locator("#records article")).to_have_count(2)
    page.locator("#search").clear()
    weak_row = page.locator("#records article").filter(has_text="Weak site one").first
    weak_row.locator(".record-open").click()
    expect(page.locator("#note-favorite")).to_have_count(0)
    # Update password to verify password history
    page.locator("#note-edit").click()
    page.locator("#editor [name=password]").fill("updated-strong-password-1")
    page.locator("#editor #editor-save").click()
    expect(page.locator("#editor")).to_be_hidden()
    expect(page.locator(".password-history")).to_be_visible()
    page.locator(".password-history summary").click()
    expect(page.locator(".password-history-row")).to_have_count(1)
    page.get_by_role("button", name="View Password History", exact=True).click()
    expect(page.locator("#password-history-view")).to_be_visible()
    expect(page.locator(".history-screen-entry")).to_have_count(1)
    expect(page.locator(".history-screen-entry")).to_contain_text("••••••••••••")
    page.locator("#history-toggle-all").click()
    expect(page.locator(".history-screen-entry")).to_contain_text("password123")
    page.locator("#history-back").click()
    page.locator("#note-back").click()
    expect(page.locator("#favorites-quick")).to_have_count(0)

    # Verify HIBP k-anonymity scanner sends only 5-char prefixes
    hibp_paths = []
    def mock_hibp(route):
        prefix = route.request.url.rsplit("/", 1)[-1]
        hibp_paths.append(prefix)
        body = "C6008F9CAB4083784CBD1874F76618D2A97:42\n" if prefix == "CBFDA" else "00000000000000000000000000000000000:0\n"
        route.fulfill(status=200, content_type="text/plain", body=body)
    page.route("https://api.pwnedpasswords.com/range/*", mock_hibp)
    nav.get_by_role("button", name="Tools", exact=True).click()
    page.get_by_role("button", name="Data breach scanner").click()
    page.locator("#breach-scan-btn").click()
    expect(page.locator("#breach-results")).to_contain_text("Weak site two")
    assert hibp_paths and all(re.fullmatch(r"[0-9A-F]{5}", p) for p in hibp_paths), hibp_paths
    page.locator("#breach-scanner [data-close]").click()
    page.unroute("https://api.pwnedpasswords.com/range/*")

    # External Chrome CSV (semicolon + UTF-8 BOM) & Bitwarden JSON import with file-picker hide protection + non-destructive backup verification
    open_settings(page)
    expect(page.locator("#backup-health-status, #device-backup-status, #settings-verify-backup")).to_have_count(0)
    page.locator("#settings-import").click()
    # Clicking file input protects against lockOnHide when mobile OS file picker hides the WebView
    page.evaluate("""() => {
        document.querySelector('#import-passwords-file').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    expect(page.locator("#unlocked")).to_be_visible()
    expect(page.locator("#import-data")).to_be_visible()
    page.locator("#import-passwords-file").set_input_files({
        "name": "chrome.csv",
        "mimeType": "text/csv",
        "buffer": "\uFEFFsep=;\nname;url;username;password;note\nWeak site two;https://weak2.test;;password123;dup\nImported App;https://imported.example.test;alice@example.test;ImportedPass1!;ملاحظة استيراد\n".encode("utf-8"),
    })
    expect(page.locator("#import-preview")).to_be_visible()
    expect(page.locator("#import-preview-list .import-preview-row")).to_have_count(2)
    page.locator("#import-confirm-btn").click()
    expect(page.locator("#import-passwords-dialog")).to_be_hidden()
    close_settings(page)
    expect(page.locator("#notice")).to_contain_text("1 imported")
    expect(page.locator("#records")).to_contain_text("Imported App")
    imported_row = page.locator("#records article").filter(has_text="Imported App")
    imported_row.locator(".more-item").click()
    page.locator("#item-view").get_by_role("button", name="Copy Note", exact=True).click()
    wait_until(page, "async () => (await navigator.clipboard.readText()) === 'ملاحظة استيراد'")
    page.locator("#records article").filter(has_text="Weak site two").first.locator(".more-item").click()
    page.locator("#item-view").get_by_role("button", name="Copy Note", exact=True).click()
    expect(page.locator("#notice")).to_have_text("This item has no note to copy.")
    imported_row.locator(".record-open").click()
    page.locator("#password-view-fields .item-field").filter(has=page.get_by_text("Password", exact=True)).get_by_role("button", name="Show", exact=True).click()
    expect(page.locator("#password-view-fields")).to_contain_text("ImportedPass1!")
    page.locator("#note-back").click()
    imported_row.locator(".more-item").click()
    page.locator("#item-view").get_by_role("button", name="Move to Trash", exact=True).click()
    page.locator("#remove button.danger").click()
    expect(imported_row).to_have_count(0)
    browse.click()
    page.get_by_role("button", name="Trash", exact=True).click()
    expect(imported_row.locator(".record-body small")).to_have_text("alice@example.test")
    imported_row.locator(".more-item").click()
    page.locator("#item-view").get_by_role("button", name="Restore", exact=True).click()
    expect(imported_row).to_have_count(0)
    home.click()
    assert page.evaluate("window.cspViolations") == []

    # Also test Bitwarden JSON import + update policy with two entries targeting the same item
    open_settings(page)
    page.locator("#settings-import").click()
    bw_json = json.dumps({
        "encrypted": False,
        "folders": [{"id": "bw-f1", "name": "Imported Folder"}],
        "items": [
            {
                "type": 1,
                "folderId": "bw-f1",
                "name": "Bitwarden Entry",
                "login": {"uris": [{"uri": "https://bw.example.test"}], "username": "bw@example.test", "password": "BwSecretValue9!"},
            },
            {
                "type": 1,
                "name": "Imported App",
                "login": {"uris": [{"uri": "https://imported.example.test"}], "username": "alice@example.test", "password": "ImportedPassUpdated2!"},
            },
        ],
    }).encode("utf-8")
    page.locator("#import-passwords-file").set_input_files({
        "name": "bitwarden.json",
        "mimeType": "application/json",
        "buffer": bw_json,
    })
    expect(page.locator("#import-preview")).to_be_visible()
    page.locator("#import-duplicate-policy").select_option("update")
    page.locator("#import-confirm-btn").click()
    expect(page.locator("#import-passwords-dialog")).to_be_hidden()
    close_settings(page)
    expect(page.locator("#records")).to_contain_text("Bitwarden Entry")
    page.locator("#records article").filter(has_text="Imported App").locator(".record-open").click()
    page.locator("#password-view-fields .item-field").filter(has=page.get_by_text("Password", exact=True)).get_by_role("button", name="Show", exact=True).click()
    expect(page.locator("#password-view-fields")).to_contain_text("ImportedPassUpdated2!")
    page.locator("#note-back").click()

    page.evaluate("document.querySelector('#backup-reminder-verify').click()")
    page.locator("#verify-backup-dialog [name=backup]").set_input_files({
        "name": "workspace.json", "mimeType": "application/json", "buffer": snapshot.encode(),
    })
    page.locator("#verify-backup-dialog [name=password]").fill(MASTER)
    page.locator("#verify-backup-dialog button[type=submit]").click()
    expect(page.locator("#verify-backup-result")).to_contain_text("Backup verified:")
    page.locator("#verify-backup-dialog .accounts-back").click()

    open_password_recovery(page)
    page.locator("#reset-recovery").click()
    page.locator("#recovery-reset-submit").click()
    confirm_master(page, MASTER)
    code = page.locator("#recovery-code")
    code_format = re.compile(r"^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){5}$")
    expect(code).to_have_text(code_format, timeout=20000)
    old_secret = code.text_content()
    hold(code)
    wait_until(page, "async expected => (await navigator.clipboard.readText()) === expected", arg=old_secret)
    expect(page.locator("#recovery-keep")).to_have_text(EN["recovery.keep"])
    confirm_recovery_code(page)
    expect(code).to_have_text("")
    first_wrapper = stored_vaults(page)[0]["recovery"]

    # A new code that cannot be saved stays on screen, and the old one keeps working.
    page.evaluate("""() => {
        window.savedPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = () => { throw new DOMException('fixture', 'QuotaExceededError'); };
    }""")
    page.locator("#reset-recovery").click()
    page.locator("#recovery-reset-submit").click()
    confirm_master(page, MASTER)
    expect(page.locator("#recovery-reset-form .form-message")).not_to_have_text("", timeout=20000)
    expect(code).to_have_text("")
    page.evaluate("() => { IDBObjectStore.prototype.put = window.savedPut; }")
    unsaved = new_recovery_code(page, MASTER)
    page.evaluate("""() => {
        IDBObjectStore.prototype.put = () => { throw new DOMException('fixture', 'QuotaExceededError'); };
    }""")
    page.locator("#recovery-confirm").click()
    expect(page.locator("#recovery-reset-form .form-message")).not_to_have_text("", timeout=20000)
    expect(code).to_have_text(unsaved)
    page.evaluate("() => { IDBObjectStore.prototype.put = window.savedPut; }")
    page.locator("#recovery-later").click()
    close_recovery_status(page, "recovery.discarded")
    assert stored_vaults(page)[0]["recovery"] == first_wrapper

    close_settings_page(page)
    page.locator("#clipboard-seconds").select_option("5")
    # Reset again in Arabic. The code stays left to right and the old one stops working.
    page.locator("#settings-language").select_option("ar")
    open_password_recovery(page)
    expect(page.locator("#password-recovery-title")).to_have_text(AR["settings.passwordRecovery"])
    page.locator("#reset-recovery").click()
    more = page.locator("#recovery-more")
    expect(more.locator("p").first).to_be_hidden()
    more.locator("summary").click()
    for key in ("explain", "backupWarning"):
        expect(more.get_by_text(AR[f"recovery.{key}"], exact=True)).to_be_visible()
    for hidden in ("reason", "relock", "retire"):
        expect(page.locator(f"#recovery-{hidden}")).to_be_hidden()
    expect(page.locator("#recovery-keep")).to_have_text(AR["recovery.keep"])
    page.locator("#recovery-reset-submit").click()
    confirm_master(page, MASTER)
    expect(code).to_have_text(code_format, timeout=20000)
    secret = code.text_content()
    assert secret != old_secret
    assert code.evaluate("e => getComputedStyle(e).direction") == "ltr"
    assert page.locator("html").get_attribute("dir") == "rtl"
    hint = page.locator("#recovery-copy-hint")
    expect(hint).to_have_text("")
    copy = page.locator("#recovery-copy")
    expect(copy).to_have_text(AR["recovery.copy"])
    copy.click()
    expect(copy).to_have_text(AR["recovery.copied"])
    expect(hint).to_have_text(AR["recovery.copyHint.few"].replace("{seconds}", "5"))
    wait_until(page, "async expected => (await navigator.clipboard.readText()) === expected", arg=secret)
    expect(copy).to_have_text(AR["recovery.copy"])
    wait_until(page, "async () => (await navigator.clipboard.readText()) === ''", timeout=15000)
    page.get_by_role("button", name=AR["recovery.confirm"], exact=True).click()
    expect(page.locator("#recovery-reset-dialog")).to_be_hidden(timeout=20000)
    close_settings_page(page)
    page.locator("#settings-language").select_option("en")
    stored = page.evaluate("""async () => {
        const values = [...Object.values(localStorage), ...Object.values(sessionStorage)];
        for (const { name } of await indexedDB.databases()) {
            const db = await new Promise(done => { indexedDB.open(name).onsuccess = e => done(e.target.result); });
            for (const store of db.objectStoreNames) {
                values.push(...await new Promise(done => {
                    db.transaction(store).objectStore(store).getAll().onsuccess = e => done(e.target.result);
                }));
            }
            db.close();
        }
        return JSON.stringify(values);
    }""")
    assert '"recovery"' in stored
    for value in (old_secret, secret):
        assert value not in stored and value.replace("-", "") not in stored
    close_settings(page)
    lock_app(page)
    page.locator("#recover-vault").click()
    recovered_password = "A different local vault passphrase"
    page.locator("#recover-form [name=code]").fill(old_secret)
    page.locator("#recover-form [name=password]").fill(recovered_password)
    page.locator("#recover-form [name=confirm]").fill(recovered_password)
    page.locator("#recover-form button[type=submit]").click()
    expect(page.locator("#recover-form .form-message")).not_to_have_text("", timeout=20000)
    expect(page.locator("#recover-dialog")).to_be_visible()
    page.locator("#recover-form [name=code]").fill("")
    page.locator("#recover-form [name=code]").press_sequentially(secret.replace("-", "").lower())
    expect(page.locator("#recover-form [name=code]")).to_have_value(secret)
    page.locator("#recover-form [name=password]").fill(recovered_password)
    page.locator("#recover-form [name=confirm]").fill(recovered_password)
    page.locator("#recover-form button[type=submit]").click()
    expect(page.locator("#recovery-confirm")).to_be_visible(timeout=25000)
    expect(page.locator("#recover-dialog")).to_be_hidden()
    expect(page.locator("#recovery-reason")).to_have_text(EN["recovery.used"])
    assert page.locator("#recovery-code").text_content() != secret
    confirm_recovery_code(page)
    lock_app(page)
    page.locator("#master").fill(recovered_password)
    page.locator("#unlock-submit").click()
    expect(page.locator("#records")).to_contain_text("Travel card")
    assert not errors, errors
    context.close()
    print("Workspace: typed items, custom fields, reminders, folders, trash, local password health, settings, import and recovery passed")


def set_old_recovery(page, envelope=None):
    """Give every local vault the kind of recovery wrapper that earlier releases stored."""
    page.evaluate("""async envelope => {
        const db = await new Promise(done => { indexedDB.open('password-vault').onsuccess = e => done(e.target.result); });
        const store = db.transaction('vaults', 'readwrite').objectStore('vaults');
        const vaults = await new Promise(done => { store.getAll().onsuccess = e => done(e.target.result); });
        for (const vault of vaults) store.put({ ...vault, recovery: envelope });
        await new Promise(done => { store.transaction.oncomplete = done; });
        db.close();
    }""", envelope or {"version": 1, "nonce": "A" * 32, "ciphertext": "A" * 64})


def stored_vaults(page):
    return page.evaluate("""async () => {
        const db = await new Promise(done => { indexedDB.open('password-vault').onsuccess = e => done(e.target.result); });
        const vaults = await new Promise(done => {
            db.transaction('vaults').objectStore('vaults').getAll().onsuccess = e => done(e.target.result);
        });
        db.close();
        return vaults;
    }""")


def old_recovery_code_test(browser, url):
    fixture = json.loads((ROOT / "tests/fixtures/recovery-code-v1.json").read_text())
    password = "original recovery fixture password"
    with browser.new_context(viewport={"width": 390, "height": 844}) as context:
        page = context.new_page()
        page.goto(url)
        expect(page.locator("#unlock-form")).to_be_visible()
        page.evaluate("""async ({ header, envelope, record }) => {
            const db = await new Promise(done => { indexedDB.open('password-vault').onsuccess = e => done(e.target.result); });
            const change = db.transaction(['vaults', 'records'], 'readwrite');
            change.objectStore('vaults').add({ id: crypto.randomUUID(), header, recovery: envelope, created: Date.now() });
            const { id: profile } = await new Promise(done => {
                change.objectStore('vaults').getAll().onsuccess = e => done(e.target.result[0]);
            });
            change.objectStore('records').add({ profile, ...record });
            await new Promise(done => { change.oncomplete = done; });
            db.close();
        }""", fixture)
        page.reload()
        dialog = page.locator("#recovery-reset-dialog")

        def unlock(secret):
            page.locator("#master").fill(secret)
            page.locator("#unlock-submit").click()
            expect(page.locator("#unlocked")).to_be_visible(timeout=20000)

        # "Later" changes nothing, and the next unlock asks again.
        unlock(password)
        expect(dialog.get_by_role("heading", name="New recovery code")).to_be_visible()
        expect(page.locator("#recovery-retire")).to_be_hidden()
        dialog.get_by_text("Learn more", exact=True).click()
        expect(page.locator("#recovery-retire")).to_have_text(EN["recovery.retireExplain"])
        expect(page.locator("#recovery-retire")).to_be_visible()
        dialog.get_by_role("button", name="Later").click()
        expect(dialog).to_be_hidden()
        lock_app(page)
        unlock(password)
        expect(dialog).to_be_visible()

        # A code that was never confirmed opens nothing, and the old one keeps working.
        unconfirmed = new_recovery_code(page, password)
        dialog.get_by_role("button", name="Later").click()
        close_recovery_status(page, "recovery.discarded")
        assert stored_vaults(page)[0]["recovery"] == fixture["envelope"]
        lock_app(page)
        recover_vault(page, unconfirmed, MASTER, works=False)
        second = recover_vault(page, fixture["code"], MASTER)
        expect(page.locator("#records")).to_contain_text("Old code fixture")
        dialog.get_by_role("button", name="Later").click()
        close_recovery_status(page, "recovery.discarded")
        assert stored_vaults(page)[0]["recovery"] == fixture["envelope"]
        lock_app(page)

        # Leaving the app before confirming also discards the code, and the next unlock says so.
        unlock(MASTER)
        expect(page.locator("#recovery-reason")).to_have_text(EN["recovery.used"])
        abandoned = new_recovery_code(page, MASTER)
        leave_app(page)
        recover_vault(page, abandoned, MASTER, works=False)
        unlock(MASTER)
        expect(page.locator("#recovery-reason")).to_have_text(EN["recovery.inactive"])

        # Confirming removes the old wrapper, so only the new code works from now on.
        final = new_recovery_code(page, MASTER)
        confirm_recovery_code(page)
        saved, = stored_vaults(page)
        assert saved["recovery"]["version"] == 2 and not saved.get("recoveryNotice")
        assert fixture["envelope"]["ciphertext"] not in json.dumps(saved)
        lock_app(page)
        # The app slows down after a few wrong codes, so the rest follow a successful recovery.
        recover_vault(page, fixture["code"], password, works=False)
        replacement = recover_vault(page, final, password)
        confirm_recovery_code(page)
        lock_app(page)
        for dead in (final, unconfirmed):
            recover_vault(page, dead, MASTER, works=False)
        recover_vault(page, replacement, password)
        confirm_recovery_code(page)
        lock_app(page)
        for dead in (second, replacement):
            recover_vault(page, dead, MASTER, works=False)
        unlock(password)
        expect(page.locator("#records")).to_contain_text("Old code fixture")
        expect(dialog).to_be_hidden()
    print("Old recovery code: reminder, confirmation and removal passed")


def further_vault_test(browser, url):
    """An account whose server also holds a further cloud vault: this app works on its own vault as before and only lists that one."""
    email, further = "further-vault@example.test", "d" * 32
    documents = "http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/"

    def server(path, method="GET", fields=None):
        with urlopen(Request(documents + path, json.dumps({"fields": fields}).encode() if fields else None,
                             headers={"Authorization": "Bearer owner", "Content-Type": "application/json"}, method=method), timeout=10) as response:
            return json.load(response)

    def unlock(page, password, text):
        page.locator("#master").fill(password)
        page.locator("#unlock-submit").click()
        expect(page.locator("#unlocked")).to_be_visible(timeout=20000)
        postpone_recovery_code(page)
        expect(page.locator("#records").get_by_text(text, exact=True)).to_be_visible(timeout=20000)

    def link(page):
        open_sync(page)
        page.get_by_role("button", name="Link current vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)
        go_home(page)

    uid = create_google_fixture(email, "hirz-further-vault-fixture")
    server(f"invitations/{email}", "PATCH", {"active": {"booleanValue": True}, "updatedAt": {"timestampValue": "2026-01-01T00:00:00Z"}})
    sent = []
    with browser.new_context() as one, browser.new_context() as two:
        for context in (one, two):
            context.on("request", lambda request: sent.append(request.url.encode() + (request.post_data_buffer or b"")))
        a, b = one.new_page(), two.new_page()
        google_login(a, url, email)
        a.locator("#sync [data-close]").click()
        choose_new(a)
        a.locator("#vault-name").fill("Own vault")
        open_vault(a, create=True)
        save_record(a, "Own item", username="own")
        link(a)

        random = {name: {"bytesValue": b64encode(bytes([7]) * size).decode()} for name, size in (("salt", 16), ("nonce", 24), ("ciphertext", 48))}
        created = {"createdAt": {"timestampValue": "2026-01-01T00:00:00Z"}}
        place = f"users/{uid}/vaults/{further}"
        server(place, "PATCH", {"version": {"integerValue": "1"}, "vaultId": {"stringValue": further}, **random, **created})
        for index in range(3):
            server(f"{place}/records/{index:032x}", "PATCH", {
                "version": {"integerValue": "1"}, "revision": {"integerValue": "1"}, "nonce": random["nonce"], "ciphertext": random["ciphertext"],
                **created, "updatedAt": {"timestampValue": "2100-01-01T00:00:00Z"}})
        untouched = server(place), server(f"{place}/records")
        assert len(untouched[1]["documents"]) == 3

        # Download, unlock, sync in both directions and a new name.
        google_login(b, url, email)
        b.get_by_role("button", name="Download cloud vault").click()
        rows = b.locator("#cloud-vaults-list li")
        expect(rows).to_have_count(2, timeout=25000)
        expect(rows.first).to_contain_text(f"2026 · {further[:5]}")  # The oldest is first, and that is the one of the server.
        rows.last.get_by_role("button", name="Download").click()
        expect(b.locator("#sync")).not_to_be_visible(timeout=25000)
        expect(b.locator("#cloud-vaults")).not_to_be_visible()
        unlock(b, MASTER, "Own item")
        save_record(a, "Changed on one", editing=True)
        expect(b.locator("#records").get_by_text("Changed on one", exact=True)).to_be_visible(timeout=45000)
        save_record(b, "Changed on two", editing=True)
        expect(a.locator("#records").get_by_text("Changed on two", exact=True)).to_be_visible(timeout=45000)
        open_settings(a)
        a.locator("#rename-vault").click()
        a.locator("#rename-vault-dialog [name=name]").fill("Own vault renamed")
        a.locator("#rename-vault-dialog .main-button").click()
        close_settings(a)
        expect(b.locator("#current-vault-name")).to_have_text("Own vault renamed", timeout=45000)

        # A recovery code, a new master password, and the code on the other device.
        open_password_recovery(a)
        a.locator("#reset-recovery").click()
        code = new_recovery_code(a, MASTER)
        confirm_recovery_code(a)
        expect(b.locator("#locked")).to_be_visible(timeout=45000)
        changed, recovered = "Changed password beside another vault", "Recovered password beside another vault"
        change_vault_password(a, changed)
        b.reload()
        wait_for_sign_in(b, email)
        unlock(b, changed, "Changed on two")
        lock_app(b)
        recover_vault(b, code, recovered)
        confirm_recovery_code(b)
        expect(a.locator("#locked")).to_be_visible(timeout=45000)
        unlock(a, recovered, "Changed on two")

        # Deleting the cloud copy, linking the same vault again, and deleting both copies for good.
        own = lambda: [row["fields"]["vaultId"]["stringValue"] for row in server(f"users/{uid}/vault").get("documents", [])]
        vault_id, = own()
        delete_vault_copy(a, "cloud", recovered)
        assert own() == []
        unlock(a, recovered, "Changed on two")
        link(a)
        assert own() == [vault_id]
        delete_vault_copy(a, "both", recovered)
        assert own() == [] and server(f"users/{uid}/deletedVaults/{vault_id}")["name"].endswith(vault_id)
        open_sync(a)
        a.get_by_role("button", name="Download cloud vault").click()
        expect(a.locator("#cloud-vaults-list li")).to_have_count(1, timeout=25000)  # Only the further one is left.
        expect(a.locator("#cloud-vaults-list li")).to_contain_text(further[:5])

    assert (server(place), server(f"{place}/records")) == untouched, "The further vault changed"
    assert any(b"/vault/header" in request for request in sent)
    assert not any(further.encode() in request for request in sent), "The further vault was asked for"
    # Linking a vault looks whether that same vault is there already.
    asked = {found for request in sent for found in re.findall(rb"/vaults\b(?:/|%2F)?(\w*)", request)}
    assert asked <= {vault_id.encode()}, asked
    print("Further cloud vault beside the own one: unlock, sync, name, recovery code, master password and deletion passed; it stayed untouched")


def shared_recovery_test(browser, url):
    """One code opens a synced vault on any device, and a new one retires it everywhere."""
    def approve(email, subject):
        uid = create_google_fixture(email, subject)
        fields = {"active": {"booleanValue": True}, "updatedAt": {"timestampValue": "2026-01-01T00:00:00Z"}}
        with urlopen(Request(
            f"http://127.0.0.1:8187/v1/projects/demo-password-vault/databases/(default)/documents/invitations/{email}",
            json.dumps({"fields": fields}).encode(),
            headers={"Authorization": "Bearer owner", "Content-Type": "application/json"}, method="PATCH",
        ), timeout=10):
            return uid

    def server(uid):
        return cloud_header_fixture(uid, "GET")["fields"]

    def link(page):
        open_sync(page)
        page.get_by_role("button", name="Link current vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)
        page.locator("[data-tab=home]:visible").click()

    def device(email):
        context = stack.enter_context(browser.new_context(viewport={"width": 390, "height": 844}))
        # Every byte that leaves the device is checked for the readable codes at the end.
        context.on("request", lambda request: sent.append(request.url.encode() + (request.post_data_buffer or b"")))
        page = context.new_page()
        google_login(page, url, email)
        expect(page.get_by_role("button", name="Download cloud vault")).to_be_visible(timeout=20000)
        return page

    def download(page):
        page.get_by_role("button", name="Download cloud vault").click()
        expect(page.locator("#sync")).not_to_be_visible(timeout=25000)

    def unlock(page, secret, *, asks):
        page.locator("#master").fill(secret)
        page.locator("#unlock-submit").click()
        expect(page.locator("#unlocked")).to_be_visible(timeout=20000)
        expect(page.locator("#recovery-reset-dialog")).to_be_visible(visible=asks)

    def cut_off(page, *, deliver):
        """Go offline at the moment of saving. The save can still arrive, but its reply never does."""
        waiting = [deliver]
        restarting = []

        def handle(route):
            # The old page retries its save. A late retry must not cut the restarted app off again.
            if not restarting:
                page.context.set_offline(True)
            if waiting[0]:
                waiting[0] = False
                route.fetch()
            route.abort()

        def restart():
            # Saves stay blocked until the old page is gone, so it cannot finish one late.
            restarting.append(True)
            page.context.set_offline(False)
            page.reload()
            wait_for_sign_in(page, email)
            page.unroute("**/documents:commit*")

        page.route("**/documents:commit*", handle)
        return restart

    def reset_code(page):
        open_password_recovery(page)
        page.locator("#reset-recovery").click()
        codes.append(new_recovery_code(page, first))
        return codes[-1]

    def lost_reply_cases(a, b):
        # The save arrives but its reply is lost and the server cannot be reached to ask.
        before = server(uid)["recovery"]
        code = reset_code(a)
        restart = cut_off(a, deliver=True)
        a.locator("#recovery-confirm").click()
        expect(a.locator("#recovery-reset-form .form-message")).to_have_text(EN["recovery.unsure"], timeout=60000)
        assert server(uid)["recovery"] != before
        a.locator("#recovery-later").click()
        close_recovery_status(a, "recovery.unsure")
        restart()
        unlock(a, first, asks=False)
        close_recovery_status(a, "recovery.nowActive")
        unlock(b, first, asks=False)
        assert stored_vaults(a)[0]["recovery"] == stored_vaults(b)[0]["recovery"]
        lock_app(b)
        lock_app(a)
        unlock(a, first, asks=False)
        expect(a.locator("#recovery-status-dialog")).to_be_hidden()

        # The same loss is settled at once when the server still answers.
        code = reset_code(a)
        delivered = []

        def lose_reply(route):
            if not delivered:
                delivered.append(True)
                route.fetch()
            route.abort()
        a.route("**/documents:commit*", lose_reply)
        a.locator("#recovery-confirm").click()
        expect(a.locator("#recovery-reset-dialog")).to_be_hidden(timeout=60000)
        expect(a.locator("#notice")).to_have_text(EN["recovery.retired"])
        assert delivered
        a.unroute("**/documents:commit*")

        # The server accepts the code but this device cannot store it.
        code = reset_code(a)
        a.evaluate("""() => {
            const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (value, ...rest) {
                if (value.recovery?.nonce === value.shownCode?.nonce || value.header && !value.shownCode) {
                    IDBObjectStore.prototype.put = put;
                    throw new DOMException('fixture', 'QuotaExceededError');
                }
                return put.call(this, value, ...rest);
            };
        }""")
        a.locator("#recovery-confirm").click()
        expect(a.locator("#locked")).to_be_visible(timeout=20000)
        expect(a.locator("#notice")).to_have_text(EN["recovery.retired"])
        unlock(a, first, asks=False)
        close_recovery_status(a, "recovery.nowActive")

        # The app locks while a save fails. The code is off, and the next unlock says so.
        before = server(uid)
        code = reset_code(a)
        restart = cut_off(a, deliver=False)
        a.locator("#recovery-confirm").click()
        expect(a.locator("#recovery-confirm")).to_be_disabled()
        hide_app(a)
        restart()
        assert server(uid) == before
        recover_vault(a, code, second, works=False)
        unlock(a, first, asks=True)
        expect(a.locator("#recovery-reason")).to_have_text(EN["recovery.inactive"])
        a.locator("#recovery-later").click()

        # The app locks while a save succeeds. The code is on, whatever the user saw.
        code = reset_code(a)
        restart = cut_off(a, deliver=True)
        with a.expect_request("**/documents:commit*"):
            a.locator("#recovery-confirm").click()
        wait_for_server(before)
        hide_app(a)
        restart()
        unlock(a, first, asks=False)
        close_recovery_status(a, "recovery.nowActive")
        lock_app(a)
        codes.append(recover_vault(b, code, first))
        confirm_recovery_code(b)
        unlock(a, first, asks=False)

    def wait_for_server(before):
        deadline = time.monotonic() + 20
        while server(uid)["recovery"] == before["recovery"]:
            assert time.monotonic() < deadline, "The save never reached the server"
            a.wait_for_timeout(50)

    sent, codes = [], []
    first, second = "Second shared vault password", "Third shared vault password"
    with ExitStack() as stack:
        # A device-only code in the shared format starts working everywhere once the vault is linked.
        local_uid = approve("linked-code@example.test", "hirz-linked-code-fixture")
        page = device("linked-code@example.test")
        page.locator("#sync [data-close]").click()
        open_vault(page, create=True)
        open_password_recovery(page)
        page.locator("#reset-recovery").click()
        expect(page.locator("#recovery-keep")).to_have_text(EN["recovery.keep"])
        expect(page.locator("#recovery-relock")).to_be_hidden()
        codes.append(new_recovery_code(page, MASTER))
        confirm_recovery_code(page)
        close_settings(page)
        link(page)
        stored = server(local_uid)["recovery"]["mapValue"]["fields"]
        assert set(stored) == {"version", "salt", "nonce", "ciphertext"}
        page.context.close()

        # An old code never reaches the server, and a vault without a shared code asks once per device.
        email = "shared-code@example.test"
        uid = approve(email, "hirz-shared-code-fixture")
        a = device(email)
        a.locator("#sync [data-close]").click()
        open_vault(a, create=True)
        save_record(a, "Shared code fixture")
        set_old_recovery(a)
        lock_app(a)
        open_vault(a)
        link(a)
        assert "recovery" not in server(uid)
        b = device(email)
        download(b)
        expect(b.locator("#recover-vault")).to_be_hidden()
        unlock(b, MASTER, asks=True)
        expect(b.locator("#recovery-reason")).to_have_text(EN["recovery.lost"])

        # Leaving the app is not an answer. The code that was on screen never worked, and the vault still has none.
        codes.append(new_recovery_code(b, MASTER))
        leave_app(b)
        for _ in range(2):
            wait_for_sign_in(b, email)
            unlock(b, MASTER, asks=True)
            expect(b.locator("#recovery-reason")).to_have_text(EN["recovery.inactive"])
            leave_app(b)
        wait_for_sign_in(b, email)
        assert "recovery" not in server(uid)
        unlock(b, MASTER, asks=True)
        codes.append(new_recovery_code(b, MASTER))
        b.locator("#recovery-later").click()
        close_recovery_status(b, "recovery.discardedNone")
        lock_app(b)
        unlock(b, MASTER, asks=False)
        expect(b.locator("#recovery-status-dialog")).to_be_hidden()

        # Nothing changes before the confirmation, nor when the connection drops during it.
        lock_app(a)
        unlock(a, MASTER, asks=True)
        expect(a.locator("#recovery-keep")).to_have_text(EN["recovery.keepShared"])
        codes.append(new_recovery_code(a, MASTER))
        expect(a.locator("#recovery-relock")).to_have_text(EN["recovery.relockShared"])
        expect(a.locator("#recovery-relock")).to_be_visible()
        before = server(uid)
        a.context.set_offline(True)
        a.locator("#recovery-confirm").click()
        expect(a.locator("#recovery-reset-form .form-message")).not_to_have_text("", timeout=20000)
        expect(a.locator("#recovery-code")).to_have_text(codes[-1])
        a.context.set_offline(False)
        a.route("**/documents:commit*", lambda route: route.fulfill(status=403, json={
            "error": {"code": 403, "message": "fixture", "status": "PERMISSION_DENIED"}}))
        a.locator("#recovery-confirm").click()
        expect(a.locator("#recovery-confirm")).to_be_enabled(timeout=20000)
        expect(a.locator("#recovery-reset-form .form-message")).to_have_text(EN["recovery.notSaved"])
        assert server(uid) == before
        assert stored_vaults(a)[0]["recovery"]["version"] == 1
        a.unroute("**/documents:commit*")

        # The confirmation replaces the header and the code together and locks the other device once.
        confirm_recovery_code(a)
        after = server(uid)
        assert after["recovery"] and after["salt"] != before["salt"]
        expect(b.locator("#locked")).to_be_visible(timeout=20000)
        unlock(b, MASTER, asks=False)
        shared = stored_vaults(b)[0]["recovery"]
        assert shared["version"] == 2 and shared == stored_vaults(a)[0]["recovery"]

        # A password change keeps the code. It then opens the vault on a device that never saw it before.
        change_vault_password(a, first)
        assert server(uid)["recovery"] == after["recovery"]
        c = device(email)
        download(c)
        codes.append(recover_vault(c, codes[-1].replace("-", " ").lower(), second))
        expect(c.locator("#records")).to_contain_text("Shared code fixture")
        expect(c.locator("#recovery-reason")).to_have_text(EN["recovery.used"])
        assert server(uid)["recovery"] == after["recovery"]
        confirm_recovery_code(c)
        assert server(uid)["recovery"] != after["recovery"]
        for page in (a, b):
            expect(page.locator("#locked")).to_be_visible(timeout=20000)
            recover_vault(page, codes[-2], first, works=False)

        # The replacement works on another device. Postponing its successor asks again at the next unlock.
        codes.append(recover_vault(b, codes[-1], first))
        b.locator("#recovery-later").click()
        close_recovery_status(b, "recovery.discarded")
        lock_app(b)
        unlock(b, first, asks=True)
        unlock(a, first, asks=False)

        # When two devices create a code at once, only the first one counts.
        open_password_recovery(a)
        a.locator("#reset-recovery").click()
        codes.append(new_recovery_code(a, first))
        a.context.set_offline(True)
        codes.append(new_recovery_code(b, first))
        confirm_recovery_code(b)
        a.route("**/Listen/**", lambda route: route.abort())
        a.context.set_offline(False)
        a.locator("#recovery-confirm").click()
        expect(a.locator("#locked")).to_be_visible(timeout=20000)
        expect(a.locator("#notice")).to_have_text(re.compile(
            "|".join(re.escape(EN[key]) for key in ("recovery.conflict", "vault.credentialsChanged"))))
        a.unroute("**/Listen/**")
        a.reload()
        wait_for_sign_in(a, email)
        recover_vault(a, codes[-2], second, works=False)
        # The code this device showed never worked, so it says so once.
        unlock(a, first, asks=True)
        expect(a.locator("#recovery-reason")).to_have_text(EN["recovery.inactive"])
        a.locator("#recovery-later").click()
        lock_app(a)
        unlock(a, first, asks=False)
        assert stored_vaults(a)[0]["recovery"] == stored_vaults(b)[0]["recovery"]

        lost_reply_cases(a, b)

        # An earlier release that recreates the header drops the code, and a swapped one is not trusted.
        fields = server(uid)
        random = {key: {"bytesValue": b64encode(bytes([7]) * size).decode()}
                  for key, size in (("salt", 16), ("nonce", 24), ("ciphertext", 48))}
        swapped = {"mapValue": {"fields": {"version": {"integerValue": "2"}, **random}}}
        for changed in ({key: value for key, value in fields.items() if key != "recovery"},
                        {**fields, "recovery": swapped}):
            cloud_header_fixture(uid, "PATCH", changed)
            for _ in range(2):
                lock_app(a)
                unlock(a, first, asks=True)
                expect(a.locator("#recovery-reason")).to_have_text(EN["recovery.lost"])
                a.locator("#recovery-later").click()
        lock_app(a)
        unlock(a, first, asks=True)
        codes.append(new_recovery_code(a, first))
        confirm_recovery_code(a)
        assert server(uid)["recovery"] != swapped
        lock_app(a)
        unlock(a, first, asks=False)

        # The readable codes never left a device or reached its storage.
        saved = json.dumps([stored_vaults(page) for page in (a, b, c)])
    traffic = b"\n".join(sent).upper()
    assert b"RECOVERY" in traffic and len(set(codes)) == len(codes)
    for code in codes:
        plain = code.replace("-", "")
        for form in (code, plain, b64encode(code.encode()).decode(), b64encode(plain.encode()).decode()):
            assert form.upper().encode() not in traffic
            assert form not in saved
    print("Shared recovery code: any device, replacement, conflicts, lost codes and privacy passed")


def totp_test(browser, url):
    with browser.new_context(has_touch=True, permissions=["clipboard-read", "clipboard-write"]) as context:
        page = context.new_page()
        cdp = context.new_cdp_session(page)
        cdp.send("WebAuthn.enable")
        cdp.send("WebAuthn.addVirtualAuthenticator", {"options": {
            "protocol": "ctap2", "ctap2Version": "ctap2_1", "transport": "internal",
            "hasResidentKey": True, "hasUserVerification": True, "hasPrf": True,
            "isUserVerified": True, "automaticPresenceSimulation": True,
        }})
        page.goto(url.replace("127.0.0.1", "localhost"))
        page.clock.install()
        open_vault(page, create=True)
        add_password(page)
        page.locator("#editor [name=title]").fill("Two-step account")
        page.locator("#editor [name=username]").fill("alice@example.test")
        page.locator("#editor [name=password]").fill("a strong account secret")
        page.locator("#editor-add-totp").click()
        page.locator("#editor [name=totp]").fill("JBSWY3DPEHPK3PXP")
        page.get_by_role("button", name="Save account", exact=True).click()

        account = page.locator("#records .record-open")
        expect(account).to_be_visible()
        box = account.bounding_box()
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
            {"x": box["x"] + 10, "y": box["y"] + 10},
        ]})
        page.clock.run_for(600)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        wait_until(page, "async () => (await navigator.clipboard.readText()) === 'a strong account secret'")
        expect(page.locator("#note-view")).to_be_hidden()
        account.click()
        username = page.locator("#password-view-fields .item-field").filter(has_text="alice@example.test")
        username.focus()
        username.press("Control+C")
        wait_until(page, "async () => (await navigator.clipboard.readText()) === 'alice@example.test'")
        card = page.locator(".totp-field")
        value = card.locator(".totp-value")
        show = card.get_by_role("button", name="Show", exact=True)
        expect(value).to_have_text("••••••")
        expect(card.locator(".totp-countdown")).to_be_hidden()
        show.click()
        expect(page.locator("#notice")).to_contain_text("Set up passkey unlock")
        hold(value)
        expect(value).to_have_text("••••••")
        assert page.evaluate("navigator.clipboard.readText()") == "alice@example.test"

        open_settings(page)
        page.locator("#open-authenticator").click()
        expect(page.locator("#totp-verification")).to_be_checked()
        page.locator("#authenticator-settings [data-close]").click()
        turn_on_quick_unlock(page)
        close_settings(page)
        account.click()

        # Hold the browser assertion until the test releases it, then use the virtual device.
        page.evaluate("""() => {
            const get = navigator.credentials.get.bind(navigator.credentials);
            navigator.credentials.get = async options => {
                if (window.deferVerification) {
                    await new Promise((resolve, reject) => {
                        window.approveVerification = resolve;
                        window.rejectVerification = () => reject(new DOMException('Canceled', 'NotAllowedError'));
                    });
                }
                return get(options);
            };
            window.deferVerification = true;
        }""")
        show.click()
        expect(show).to_be_disabled()
        expect(value).to_have_text("••••••")
        expect(card.locator(".totp-countdown")).to_be_hidden()
        page.evaluate("window.rejectVerification()")
        expect(show).to_be_enabled()
        expect(value).to_have_text("••••••")

        show.click()
        expect(show).to_be_disabled()
        page.evaluate("window.approveVerification()")
        expect(value).to_have_text(re.compile(r"^\d{6}$"))
        expect(card.locator(".totp-countdown")).to_be_visible()
        page.clock.fast_forward(30_100)
        expect(value).to_have_text("••••••")
        expect(card.locator(".totp-countdown")).to_be_hidden()

        hold(value)
        assert page.evaluate("navigator.clipboard.readText()") == ""
        expect(value).to_have_text("••••••")
        page.evaluate("window.approveVerification()")
        wait_until(page, "async () => /^[0-9]{6}$/.test(await navigator.clipboard.readText())")
        expect(value).to_have_text("••••••")

        page.evaluate("window.deferVerification = false")
        show.click()
        expect(value).to_have_text(re.compile(r"^\d{6}$"))
        page.locator("#note-back").click()
        account.click()
        expect(value).to_have_text("••••••")
        open_settings(page)
        page.locator("#open-authenticator").click()
        page.locator("#totp-verification").uncheck()
        page.locator("#authenticator-settings [data-close]").click()
        close_settings(page)
        account.click()
        page.evaluate("window.deferVerification = true")
        show.click()
        expect(value).to_have_text(re.compile(r"^\d{6}$"))
    print("TOTP: hidden by default, device verification before reveal and copy, expiry and reset passed")


def vault_store_test(browser, url):
    """The storage rules of the web, Windows and Android app side by side. VaultStoreTest.kt repeats them on a phone."""
    with tempfile.TemporaryDirectory() as folder, browser.new_context() as context:
        script = Path(folder) / "store-checks.js"
        subprocess.run(["node", str(ROOT / "scripts/build-store-checks.mjs"), str(script), "--stand-in"], check=True)
        page = context.new_page()
        page.goto(url.rstrip("/") + "/manifest.webmanifest")
        page.evaluate(script.read_text(encoding="utf-8") + "\nwindow.storeChecks = storeChecks; 0")
        names = page.evaluate("storeChecks.names") + ["sameRulesOnWindows"]
        assert len(names) > 10
        for name in names:
            problem = page.evaluate("name => storeChecks.run(name)", name)
            assert not problem, f"{name}: {problem}"
    print("Vault storage: the same rules on every platform, the move into the Android app and back, and every interruption passed")


def android_autofill_test(browser, url):
    # Exercise the real vault worker and picker with a simulated Capacitor request.
    context = browser.new_context()
    context.add_init_script("""(() => {
        window.androidBridge = {};
        const methods = ['autofillStatus', 'installedAutofillApps', 'autofillSigner', 'autofillTarget', 'completeAutofill',
            'openAutofillSettings', 'keyboardSettings', 'setKeyboardSetting', 'configureKeyboard', 'openLoginFieldDetection',
            'copyKeyboardCommand', 'setLoginFieldDetection', 'disableAutofill', 'grantKeyboardPermission', 'openShizuku', 'configureSiteCredentials', 'autofillPending', 'setCaptureAllowed', 'clearClipboard', 'cancelAutofill', 'autofillRequests',
            'autofillDomains', 'setAutofillDomain', 'openAutofillBrowser', 'cardNfcStatus', 'openCardNfcSettings', 'readCardNfc', 'stopCardReader'];
        window.Capacitor = {
            PluginHeaders: [{ name: 'HirzDevice', methods: methods.map(name => ({ name, rtype: 'promise' })) }],
            async nativePromise(plugin, method, options) {
                if (method === 'cardNfcStatus') return { supported: true, enabled: Boolean(window.nfcEnabled) };
                if (method === 'openCardNfcSettings') { window.nfcEnabled = true; return {}; }
                if (method === 'readCardNfc') return { number: '4111111111111111', expiry: '11/29' };
                if (method === 'autofillStatus') return { supported: true, enabled: true, siteCredentials: true, ...window.fillExtras };
                if (method === 'autofillRequests') return { requests: window.fillRequests ?? [] };
                if (method === 'installedAutofillApps') return { apps: [
                    { pkg: 'app.example', signature: 'fixture-signature', label: 'Example App' },
                    { pkg: 'app.second', signature: 'second-signature', label: 'Second App' },
                    { pkg: 'com.example.icons', label: 'Native Icon App', icon: 'data:image/png;base64,' +
                        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgi9gDAAGaASNYvPB+AAAAAElFTkSuQmCC' }
                ] };
                if (method === 'autofillSigner') return { signature: 'fixture-signature' };
                if (method === 'autofillPending') {
                    if (options.token) {
                        const remaining = JSON.parse(sessionStorage.getItem('pending') || '[]').filter(c => c.token !== options.token);
                        sessionStorage.setItem('pending', JSON.stringify(remaining));
                    }
                    return { changes: JSON.parse(sessionStorage.getItem('pending') || '[]') };
                }
                if (method === 'autofillTarget') return { target: JSON.parse(sessionStorage.getItem('target')) };
                if (method === 'completeAutofill') {
                    window.filled = options;
                    document.body.dataset.delivered = 'yes';
                }
                if (method === 'openAutofillSettings') window.openedSettings = true;
                window.keyboard ??= { granted: false, automatic: true, detection: false, shizukuInstalled: false, returnAfterFill: false };
                if (method === 'keyboardSettings') return { detectionRunning: window.keyboard.detection, ...window.keyboard };
                if (method === 'setKeyboardSetting') {
                    if (window.failKeyboard) throw Error('fixture');
                    window.keyboard[options.name] = options.enabled;
                }
                if (['configureKeyboard', 'openLoginFieldDetection', 'copyKeyboardCommand'].includes(method)) {
                    (window.keyboardCalls ??= []).push(method + (options?.select ? ':select' : ''));
                }
                if (method === 'grantKeyboardPermission') {
                    window.keyboard.granted = window.shizuku === 'granted';
                    return { outcome: window.shizuku ?? 'notRunning' };
                }
                if (method === 'setLoginFieldDetection') {
                    const changed = !window.refuseDetection;
                    if (changed) window.keyboard.detection = options.enabled;
                    return { changed };
                }
                if (method === 'disableAutofill') window.fillExtras = { ...window.fillExtras, enabled: false };
                if (method === 'openShizuku') document.body.dataset.shizuku = options?.message ?? 'download';
                if (method === 'configureSiteCredentials') window.openedPasskeys = true;
                if (method === 'autofillDomains') {
                    window.requestedHosts = options.hosts;
                    return { domains: options.hosts.includes('example.com') ? [{domain:'example.com', enabled:!window.domainDisabled}] : [] };
                }
                if (method === 'setAutofillDomain') window.domainDisabled = !options.enabled;
                if (method === 'openAutofillBrowser') { window.openedBrowser = options.browser; return {opened:true}; }
                return {};
            }
        };
    })()""" + STORE)
    page = context.new_page()
    page.goto(url)
    open_vault(page, create=True)
    page.locator("#add:visible, #empty-add:visible").click()
    page.locator(".sheet-action[data-create-item=card]").click()
    nfc = page.locator("#editor-card-nfc")
    expect(nfc).to_contain_text("Turn on NFC")
    nfc.click()
    assert page.evaluate("window.nfcEnabled")
    page.evaluate("window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))")
    expect(page.locator("#editor [name=cardNumber]")).to_have_value("4111111111111111")
    expect(page.locator("#editor [name=expiry]")).to_have_value("11/29")
    expect(page.locator("#editor [name=cardCode]")).to_have_value("")
    expect(page.locator("#editor [name=cardPin]")).to_have_value("")
    page.locator("#editor [data-close]").click()
    open_settings(page)
    expect(page.locator("#fill-settings [data-i18n]:visible")).to_have_text("Autofill")
    expect(page.locator("#autofill-enabled-state")).to_have_text("Enabled")
    page.locator("#fill-settings").click()
    expect(page.locator("#autofill-settings")).to_be_visible()
    expect(page.locator("#system-autofill")).to_be_checked()
    keyboard = page.locator("#autofill-settings #keyboard-automation")
    expect(keyboard).to_be_visible()
    expect(page.locator("#keyboard-enabled-state")).to_have_text("Disabled")
    keyboard.click()
    keyboard_page = page.locator("#keyboard-settings")
    expect(keyboard_page.locator("h2")).to_have_text(EN["settings.keyboardAutomation"])
    icons = keyboard_page.locator(".setting-group .icon").evaluate_all("items => items.map(item => getComputedStyle(item).maskImage)")
    assert len(icons) == len(set(icons)) == 8, icons
    expect(page.locator("#keyboard-automatic")).to_be_checked()
    detection = page.locator("#keyboard-detection")
    page.locator("#keyboard-automatic").uncheck()
    # The detection has a switch of its own, whether HirzPass changes the keyboard or not.
    expect(detection).to_be_enabled()
    page.evaluate("keyboard.granted = keyboard.detection = true; window.dispatchEvent(new Event('focus'))")
    expect(detection).to_be_checked()
    detection.click()
    expect(detection).not_to_be_checked()
    page.evaluate("keyboard.granted = false; window.dispatchEvent(new Event('focus'))")
    page.locator("#keyboard-return").check()
    assert page.evaluate("[keyboard.automatic, keyboard.returnAfterFill]") == [False, True]
    page.locator("#keyboard-automatic").check()
    expect(detection).not_to_be_checked()
    # The switch turns on only after the agreement, and only once Android confirms it.
    agreement = page.locator("#keyboard-detection-dialog")
    page.evaluate("keyboard.granted = true; window.dispatchEvent(new Event('focus'))")
    expect(page.locator("#keyboard-permission-state")).to_have_text(EN["keyboard.granted"])
    detection.click()
    expect(agreement).to_contain_text(EN["keyboard.detectionNotice"])
    agreement.get_by_role("button", name="Cancel", exact=True).click()
    expect(detection).not_to_be_checked()
    assert page.evaluate("keyboard.detection") is False
    detection.click()
    agreement.get_by_role("button", name="Turn on", exact=True).click()
    expect(agreement).to_be_hidden()
    expect(detection).to_be_checked()
    # Android can stop the service and still list it as on. Then the switch is off and says why.
    stopped = page.locator("#keyboard-detection-stopped")
    expect(stopped).to_be_hidden()
    page.evaluate("keyboard.detectionRunning = false; window.dispatchEvent(new Event('focus'))")
    expect(stopped).to_have_text(EN["keyboard.detectionStopped"])
    expect(detection).not_to_be_checked()
    page.evaluate("delete keyboard.detectionRunning; window.dispatchEvent(new Event('focus'))")
    expect(stopped).to_be_hidden()
    expect(detection).to_be_checked()
    detection.click()
    expect(detection).not_to_be_checked()
    expect(agreement).to_be_hidden()
    assert page.evaluate("window.keyboardCalls ?? []") == []
    # If the device refuses, Android's own page opens and the switch stays off.
    page.evaluate("window.refuseDetection = true")
    detection.click()
    agreement.get_by_role("button", name="Turn on", exact=True).click()
    expect(agreement).to_be_hidden()
    expect(detection).not_to_be_checked()
    assert page.evaluate("keyboardCalls.splice(0)") == ["openLoginFieldDetection"]
    page.evaluate("keyboard.granted = false; window.dispatchEvent(new Event('focus'))")
    expect(page.locator("#keyboard-permission-state")).to_have_text(EN["keyboard.required"])
    page.evaluate("window.failKeyboard = true")
    page.locator("#keyboard-return").click()
    expect(page.locator("#notice")).to_have_text(EN["error.generic"])
    expect(page.locator("#keyboard-return")).to_be_checked()
    page.evaluate("window.failKeyboard = false")
    for name in ("enable", "select", "detection", "adb"):
        page.locator(f"#keyboard-{name}").click()
    expect(page.locator("#notice")).to_have_text(EN["item.copied"])
    assert page.evaluate("keyboardCalls") == [
        "configureKeyboard", "configureKeyboard:select", "openLoginFieldDetection", "copyKeyboardCommand"]
    state = page.locator("#keyboard-permission-state")
    expect(state).to_have_text(EN["keyboard.required"])
    # Without the app, the row says so and opens the download page. An app that is not connected is opened with the next step.
    shizuku = page.locator("#keyboard-shizuku")
    expect(page.locator("#keyboard-shizuku-state")).to_have_text(EN["keyboard.notInstalled"])
    page.evaluate("window.shizuku = 'notInstalled'")
    shizuku.click()
    expect(page.locator("body")).to_have_attribute("data-shizuku", "download")
    page.evaluate("window.shizuku = 'notRunning'; keyboard.shizukuInstalled = true; window.dispatchEvent(new Event('focus'))")
    expect(page.locator("#keyboard-shizuku-state")).to_have_text("")
    shizuku.click()
    expect(page.locator("body")).to_have_attribute("data-shizuku", EN["keyboard.startShizuku"])
    expect(state).to_have_text(EN["keyboard.required"])
    for outcome, notice in (("unavailable", "permissionUnavailable"), ("granted", "permissionGranted")):
        page.evaluate("value => { window.shizuku = value; }", outcome)
        shizuku.click()
        expect(page.locator("#notice")).to_have_text(EN[f"keyboard.{notice}"])
        expect(state).to_have_text(EN["keyboard.granted" if outcome == "granted" else "keyboard.required"])
    # Once the permission is there, the two ways to get it are gone. They return if it is lost.
    for name in ("shizuku", "adb"):
        expect(page.locator(f"#keyboard-{name}")).to_be_hidden()
    expect(detection).not_to_be_checked()
    page.evaluate("keyboard.detection = true; keyboard.granted = false; window.dispatchEvent(new Event('focus'))")
    expect(detection).to_be_checked()
    for name in ("shizuku", "adb"):
        expect(page.locator(f"#keyboard-{name}")).to_be_visible()
    page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
    expect(keyboard_page).to_be_hidden()
    expect(page.locator("#autofill-settings")).to_be_visible()
    passkeys = page.locator("#autofill-settings #site-credentials")
    expect(passkeys).to_be_visible()
    expect(page.locator("#passkey-enabled-state")).to_have_text("Disabled")
    passkeys.click()
    assert page.evaluate("window.openedPasskeys")
    # Returning from Android settings refreshes the labels while the screen stays open.
    page.evaluate("window.fillExtras = {keyboardEnabled: true, passkeyProviderEnabled: true}; window.dispatchEvent(new Event('focus'))")
    expect(page.locator("#keyboard-enabled-state")).to_have_text("Enabled")
    expect(page.locator("#passkey-enabled-state")).to_have_text("Enabled")
    # The text of a row opens it and never changes its switch. The switch alone turns it off.
    system = page.locator("#system-autofill")
    page.locator("#open-system-autofill").click()
    assert page.evaluate("window.openedSettings")
    expect(system).to_be_checked()
    page.evaluate("window.openedSettings = false")
    system.click()
    expect(system).not_to_be_checked()
    assert page.evaluate("window.openedSettings") is False
    system.click()
    page.wait_for_timeout(100)
    assert page.evaluate("window.openedSettings")
    expect(system).not_to_be_checked()
    page.evaluate("fillExtras.enabled = true; window.dispatchEvent(new Event('focus'))")
    expect(system).to_be_checked()
    for browser in ("chrome", "brave"):
        switch = page.locator(f"#{browser}-autofill")
        for checked in (False, True):
            switch.set_checked(checked)
            expect(page.locator("#autofill-guide")).to_be_hidden()
            page.locator(f"#open-{browser}-autofill .setting-copy small").click()
            expect(page.locator("#autofill-guide h2")).to_have_text(EN[f"autofill.{browser}"])
            page.locator("#autofill-guide [data-close]").click()
            assert switch.is_checked() is checked
    page.locator("#open-chrome-autofill").click()
    page.locator("#autofill-guide-open").click()
    assert page.evaluate("window.openedBrowser") == "chrome"
    page.locator("#autofill-guide [data-close]").click()
    # The help opens as its own page and returns to Autofill.
    page.locator("#open-autofill-help").click()
    guide = page.locator("#autofill-guide")
    expect(guide.locator("h2")).to_have_text(EN["autofill.trouble"])
    expect(guide.locator("li")).to_have_text([EN[f"autofill.{key}"] for key in ("guideAndroid", "guide.chrome", "guide.brave", "guideSamsung")])
    icons = guide.locator("li .icon").evaluate_all("items => items.map(item => getComputedStyle(item).maskImage)")
    assert len(set(icons)) == 4 and "none" not in icons, icons
    expect(page.locator("#autofill-guide-open")).to_be_hidden()
    page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
    expect(guide).to_be_hidden()
    expect(page.locator("#autofill-settings")).to_be_visible()
    # The last requests of Android say what HirzPass saw and offered.
    recent = page.locator("#autofill-requests")
    page.locator("#open-autofill-requests").click()
    expect(page.locator("#autofill-request-status")).to_have_text(EN["autofill.requestsNone"])
    recent.locator("[data-close]").click()
    page.evaluate("""window.fillRequests = [
        { app: '<b>Example</b>', time: 1767139200000, manual: true, users: 0, passwords: 0, codes: 0, unclear: 1, matches: 2, result: 'accounts' },
        { app: 'com.example.gone', time: 1767139100000, manual: false, matches: 0, result: 'error' }]""")
    page.locator("#open-autofill-requests").click()
    expect(recent.locator("li bdi")).to_have_text(["<b>Example</b>", "com.example.gone"])
    first = recent.locator("li").first
    for text in (EN["autofill.requestManual"], EN["autofill.request.accounts"].replace("{matches}", "2"), "unclear fields: 1"):
        expect(first).to_contain_text(text)
    expect(recent.locator("li").last).to_contain_text(EN["autofill.request.error"])
    expect(recent.locator("li").last).not_to_contain_text(EN["autofill.requestManual"])
    expect(page.locator("#autofill-request-status")).to_have_text("")
    page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('hirz-android-back'))")
    expect(recent).to_be_hidden()
    expect(page.locator("#autofill-settings")).to_be_visible()
    page.locator("#open-autofill-domains").click()
    expect(page.locator("#autofill-domain-status")).to_contain_text("Add a website")
    page.locator("#autofill-domains [data-close]").click()
    page.locator("#autofill-settings [data-close]").click()
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    expect(page.locator("#security-settings")).to_be_hidden()
    go_home(page)
    page.locator("#add:visible, #empty-add:visible").click()
    page.locator(".sheet-action[data-create-item=password]").click()
    page.locator("#editor [name=title]").fill("فيسبوك")
    expect(page.locator("#editor [name=url]")).to_have_value("https://www.facebook.com")
    for label in ["Example App", "Second App"]:
        page.locator("#editor-add-app").click()
        picker = page.locator("#editor-app-picker")
        expect(picker).to_be_visible()
        picker.locator("#editor-app-search").fill(label.lower())
        expect(picker.locator("#editor-app-choices").get_by_role("button")).to_have_count(1)
        picker.get_by_role("button", name=label).click()
        expect(picker).to_be_hidden()
    expect(page.locator("#editor-android-apps")).to_contain_text("Second App")
    for key, value in dict(title="Demo login", username="fixture", password="autofill-test",
                           url="https://example.com").items():
        page.locator(f"#editor [name={key}]").fill(value)
    page.locator("#editor-add-totp").click()
    expect(page.locator("#editor-scan-totp")).to_be_visible()
    page.locator("#editor [name=totp]").fill("otpauth://totp/Fixture?secret=JBSWY3DPEHPK3PXP&digits=8&period=60")
    page.get_by_role("button", name="Save account").click()
    expect(page.locator("#editor")).to_be_hidden()
    open_settings(page)
    page.locator("#fill-settings").click()
    expect(page.locator("#chrome-autofill")).to_be_checked()
    page.locator("#open-autofill-domains").click()
    domain = page.locator("#autofill-domain-list").get_by_role("switch", name="example.com")
    expect(domain).to_be_checked()
    assert page.evaluate("window.requestedHosts") == ["example.com"]
    domain.uncheck()
    expect(domain).to_be_enabled()
    page.locator("#autofill-domains [data-close]").click()
    page.locator("#open-autofill-domains").click()
    expect(domain).not_to_be_checked()
    page.locator("#autofill-domains [data-close]").click()
    page.locator("#autofill-settings [data-close]").click()
    expect(page.locator("#authenticator-state")).to_have_text("Enabled")
    page.locator("#open-authenticator").click()
    page.locator("#authenticator-switch").uncheck()
    page.locator("#authenticator-settings [data-close]").click()
    expect(page.locator("#authenticator-state")).to_have_text("Not enabled")
    close_settings(page)
    page.locator("#records .record-open").click()
    expect(page.locator("#password-view-fields .totp-field")).to_have_count(0)
    page.locator("#note-edit").click()
    expect(page.locator("#editor-add-totp")).to_be_hidden()
    expect(page.locator("#editor [name=totp]")).to_be_hidden()
    page.get_by_role("button", name="Save account").click()
    expect(page.locator("#editor")).to_be_hidden()
    page.locator("#note-back").click()
    open_settings(page)
    page.locator("#open-authenticator").click()
    page.locator("#authenticator-switch").check()
    page.locator("#totp-verification").uncheck()
    page.locator("#authenticator-settings [data-close]").click()
    close_settings(page)
    page.locator("#records .record-open").click()
    page.locator(".totp-field").get_by_role("button", name="Show", exact=True).click()
    expect(page.locator(".totp-value")).to_have_text(re.compile(r"^\d{8}$"))
    expect(page.locator("#password-view-fields .totp-countdown")).to_contain_text("s remaining")
    page.locator("#note-back").click()
    record_id = page.locator("#records .record-open").get_attribute("data-record-id")
    page.evaluate("id => sessionStorage.setItem('pending', JSON.stringify([{recordId:id, pkg:'app.third', signature:'third-signature', token:'pending.test'}]))", record_id)
    for target, matches in [
        ({"pkg": "app.third", "signature": "third-signature", "host": ""}, True),
        ({"pkg": "app.example", "signature": "unrelated", "host": ""}, False),
        ({"pkg": "com.android.chrome", "host": "example.com.unrelated.test"}, False),
        ({"pkg": "app.example", "signature": "fixture-signature", "host": ""}, True),
        ({"pkg": "app.second", "signature": "second-signature", "host": ""}, True),
        ({"pkg": "com.microsoft.emmx", "host": "example.com"}, True),
    ]:
        page.evaluate("target => sessionStorage.setItem('target', JSON.stringify(target))", target)
        page.reload()
        expect(page.locator("#fill-picker")).to_be_hidden()
        open_vault(page)
        expect(page.locator("#fill-picker")).to_be_visible()
        choice = page.locator("#fill-choices button")
        expect(choice).to_have_count(1 if matches else 0)
        assert page.evaluate("window.filled === undefined")
        if matches:
            choice.click()
            expect(page.locator("body")).to_have_attribute("data-delivered", "yes")
            filled = page.evaluate("window.filled")
            assert filled["password"] == "autofill-test" and filled["username"] == "fixture"
            assert len(filled["otp"]) == 8 and filled["otp"].isdigit()
    # Apply a password update and a native-created passkey through the same pending queue.
    changes = [
        {"recordId": record_id, "token": "pending.update", "username": "fixture",
         "password": "updated-fixture", "browser": True},
        {"recordId": "a" * 32, "token": "passkey.fixture", "account": {
            "type": "password", "title": "Fixture passkey", "username": "fixture-user",
            "url": "https://example.org", "siteKey": {"rp": "amazon.com", "id": "fixture-id",
                # Jan 2 UTC keeps the displayed year 2024 in every device time zone.
                "scalar": "fixture-only", "createdAt": 1704153600000}}},
    ]
    page.evaluate("""changes => {
        sessionStorage.setItem('pending', JSON.stringify(changes));
        sessionStorage.setItem('target', JSON.stringify({pkg:'app.third', signature:'third-signature'}));
    }""", changes)
    page.reload()
    open_vault(page)
    page.locator("#fill-choices button").click()
    expect(page.locator("body")).to_have_attribute("data-delivered", "yes")
    assert page.evaluate("window.filled.password") == "updated-fixture"
    page.evaluate("sessionStorage.removeItem('target')")
    page.reload()
    open_vault(page)
    expect(page.locator("#records .record-open").filter(has_text="Demo login")).to_have_count(1)
    page.locator('[data-tab="browse"]:visible').click()
    page.get_by_role("button", name="Passkeys", exact=True).click()
    page.locator("#records .more-item").click()
    passkey_groups = page.locator("#item-view .sheet-group")
    for index, labels in enumerate((["Launch Website", "Copy Email or Username", "Copy Note"],
                                    ["Move"], ["Edit"], ["Share", "Manage Access"],
                                    ["Attach File"], ["Move to Trash"])):
        expect(passkey_groups.nth(index).locator(".sheet-action")).to_have_text(labels)
    expect(page.locator("#item-view .sheet-action").first).to_have_attribute("href", "https://amazon.com/")
    page.locator("#item-view").get_by_role("button", name="Close", exact=True).click()
    page.locator("#records .record-open").click()
    expect(page.locator("#note-view-title")).to_have_text("amazon.com")
    fields = page.locator("#password-view-fields")
    expect(fields).to_contain_text("2024")
    expect(fields).to_contain_text("fixture-user")
    expect(fields.get_by_role("link")).to_have_attribute("href", "https://amazon.com/")
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    expect(page.locator("#note-view")).to_be_hidden()
    expect(page.locator("#records .record-open").filter(has_text="Fixture passkey")).to_be_visible()
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    expect(page.locator("#browse-panel")).to_be_visible()
    page.evaluate("window.dispatchEvent(new Event('hirz-android-back'))")
    expect(page.locator('[data-tab="home"]:visible')).to_have_attribute("aria-current", "page")

    browse_tab = page.locator('[data-tab="browse"]:visible')
    browse_tab.click()
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(browse_tab).to_have_attribute("aria-current", "page")
    expect(browse_tab).to_have_css("outline-style", "none")
    expect(page.locator("html")).not_to_have_class(re.compile(r"\bkeyboard-navigation\b"))
    page.keyboard.press("Tab")
    expect(page.locator("html")).to_have_class(re.compile(r"\bkeyboard-navigation\b"))
    page.locator('[data-tab="home"]:visible').click()

    provider = "https://icons.duckduckgo.com/ip3/"
    website_image = provider + "logos.example.test.ico"
    logo = ROOT / "web" / "icons" / "icon-192.png"
    provider_requests = []

    def serve_icon(route):
        provider_requests.append(route.request.url)
        if route.request.url == website_image:
            assert "referer" not in route.request.headers
            route.fulfill(path=logo, content_type="image/png")
        else:
            route.abort("internetdisconnected")

    page.route(provider + "*", serve_icon)
    for title, address in [("Native account", "android://abc_12=@com.example.icons/"),
                           ("Site logo", "logos.example.test:8443/login?token=hidden"),
                           ("Unavailable account", "unreachable.example.test")]:
        add_password(page)
        page.locator("#editor [name=title]").fill(title)
        page.locator("#editor [name=url]").fill(address)
        page.get_by_role("button", name="Save account").click()
        expect(page.locator("#editor")).not_to_be_visible()
        expect(page.locator("#vault-empty")).to_be_hidden()  # The list has the new item.

    records = page.locator("#records .record-open")
    installed_image = records.filter(has_text="Native account").locator(".item-icon img")
    expect(installed_image).to_have_attribute("src", re.compile(r"^data:image/png;base64,"))
    expect(records.filter(has_text="Unavailable account").locator(".item-icon > .icon-category-password")).to_have_count(1)
    website = records.filter(has_text="Site logo")
    expect(website.locator(".item-icon img")).to_have_attribute("src", website_image)
    website.click()
    expect(page.locator("#record-view-icon img")).to_have_attribute("src", website_image)
    assert provider_requests.count(website_image) == 1

    context.close()
    print("Android bridge: bound credential delivery, native and cached site icons, and offline fallback passed")


# Every check in the order of a full run. The first twelve share one browser; the others are scripts.
CHECKS = {
    "local": lambda: local_test(browser, local_url),
    "workspace": lambda: workspace_test(browser, local_url),
    "old recovery code": lambda: old_recovery_code_test(browser, local_url),
    "vault store": lambda: vault_store_test(browser, local_url),
    "android autofill": lambda: android_autofill_test(browser, local_url),
    "totp": lambda: totp_test(browser, local_url),
    "language": lambda: language_test(browser, local_url),
    "passkey": lambda: passkey_test(browser, local_url),
    "device backup": lambda: device_backup_test(browser, local_url),
    "update": lambda: update_test(browser),
    "cloud": lambda: cloud_test(browser, sync_url),
    "slow storage": lambda: slow_storage_test(browser, sync_url),
    "shared recovery": lambda: shared_recovery_test(browser, sync_url),
    "further vault": lambda: further_vault_test(browser, sync_url),
    # Settings modal nesting, unified import and compact overview layouts.
    "settings": ["settings-ui.py"],
    # Back with every control: the web app and Android, then Windows with a signed-in account.
    "navigation": ["navigation.py"],
    "navigation windows": ["navigation.py", "--windows"],
    # The device prompt on the unlock screen, in the same three versions.
    "unlock prompt": ["biometric-unlock.py"],
    "unlock prompt windows": ["biometric-unlock.py", "--windows"],
    # Something else holds the prompt, or the server does not answer: the password still opens the vault.
    "unlock wait": ["passkey-wait.py"],
    # Between the start and the items: no old page and no false empty vault. And only the rows on the screen are drawn.
    "first screen": ["first-screen.py"],
    "first screen windows": ["first-screen.py", "--windows"],
    # The press effect ends by itself and nothing stays lit after coming back.
    "press effect": ["press-effect.py"],
    "accounts": ["settings-ui.py", "--accounts"],
    # Every page, menu and dialog in the light and the dark theme.
    "theme web": ["theme-pages.py", "web"],
    "theme android": ["theme-pages.py", "android"],
    "theme windows": ["theme-pages.py", "windows"],
    # The layout of the Profile page and every button on it, in the web, Android and Windows versions.
    "profile page": ["profile-page.py"],
    "two-step": ["two-step.py"],
    # The latest page design, and the switch and folder window of the device backup.
    "latest pages web": ["latest-pages.py", "web"],
    "latest pages android": ["latest-pages.py", "android"],
    "latest pages windows": ["latest-pages.py", "windows"],
    # Unlock, create, empty vault and import, and the box that asks for the master password.
    "unlock and import": ["unlock-import.py"],
    "passkey items": ["passkey-items.py"],
    # After a sign-in: the page for choosing a vault, or the only vault at once. A vault opens before the server answers.
    "choose vault web": ["choose-vault.py", "web"],
    "choose vault android": ["choose-vault.py", "android"],
    "choose vault windows": ["choose-vault.py", "windows"],
    # Several accounts on one device: the five screens, adding, switching, logging out and removing.
    "switch account web": ["accounts.py", "web"],
    "switch account android": ["accounts.py", "android"],
    "switch account windows": ["accounts.py", "windows"],
    # What an older version saved stays, with no new sign-in.
    "switch account update": ["accounts.py", "--upgrade"],
    # The vaults of the Android app in its own database: sync after the move. And what every platform shows when the
    # saved vaults cannot be read.
    "native storage": ["native-storage.py"],
    "vault settings web": ["vault-settings.py", "web"],
    "vault settings android": ["vault-settings.py", "android"],
    "vault settings windows": ["vault-settings.py", "windows"],
    # The same accounts when something goes wrong: vaults without an owner, slow or broken storage, a list that
    # cannot be saved, two tabs at once, and autofill or a fingerprint key that fails.
    "account safety web": ["account-safety.py", "web"],
    "account safety android": ["account-safety.py", "android"],
    "account safety windows": ["account-safety.py", "windows"],
    # Without the regular check of every five minutes: an upload that failed, a live watch that stopped, removed access.
    "fewer reads web": ["fewer-reads.py", "web"],
    "fewer reads android": ["fewer-reads.py", "android"],
    "fewer reads windows": ["fewer-reads.py", "windows"],
    # An account with two cloud vaults, each at its own place.
    "cloud places web": ["cloud-places.py", "web"],
    "cloud places android": ["cloud-places.py", "android"],
    "cloud places windows": ["cloud-places.py", "windows"],
    # Creating, listing, downloading and switching between several cloud vaults.
    "cloud vaults web": ["cloud-vaults.py", "web"],
    "cloud vaults windows": ["cloud-vaults.py", "windows"],
    "cloud vaults android": ["cloud-vaults.py", "android"],
    "cloud vaults extension": ["cloud-vaults.py", "extension"],
    # One lock state and one fingerprint unlock for the popup and the full view of the browser extension.
    "extension unlock": ["extension-unlock.py"],
    "extension passkeys": ["extension-passkeys.py"],
}
# CI runs these parts side by side on separate machines, so keep them about equally long.
PARTS = [
    ["local", "totp", "cloud", "accounts", "theme web", "fewer reads web", "cloud places web"],
    ["old recovery code", "language", "shared recovery", "further vault", "choose vault web", "choose vault windows",
     "first screen", "first screen windows", "cloud places android"],
    ["slow storage", "settings", "profile page", "theme android", "unlock and import", "choose vault android", "cloud vaults extension"],
    ["passkey", "passkey items", "vault store", "native storage", "navigation", "navigation windows",
     "fewer reads android"],
    ["workspace", "android autofill", "device backup", "update",
     "unlock prompt", "unlock prompt windows", "unlock wait", "press effect", "two-step",
     "fewer reads windows"],
    ["extension unlock", "extension passkeys", "switch account update", "theme windows",
     "latest pages web", "latest pages android", "latest pages windows", "cloud places windows"],
    ["switch account web", "account safety web", "vault settings web", "cloud vaults windows"],
    ["switch account android", "account safety android", "vault settings android", "cloud vaults android"],
    ["switch account windows", "account safety windows", "vault settings windows", "cloud vaults web"],
]
assert sorted(sum(PARTS, [])) == sorted(CHECKS), "Every check must be in exactly one part"

# HIRZ_E2E_PART is "index/total", for example "0/5". Without it, everything runs.
names = list(CHECKS)
if os.getenv("HIRZ_E2E_PART"):
    index, total = map(int, os.environ["HIRZ_E2E_PART"].split("/"))
    assert total == len(PARTS), f"There are {len(PARTS)} parts, but CI started {total}"
    names = [name for name in CHECKS if name in PARTS[index]]
# After a freeze this file starts itself again, from the check that stopped.
resumed = os.getenv("HIRZ_E2E_RESUME")
if resumed:
    names = names[names.index(resumed):]
    for address in ("http://127.0.0.1:9099/emulator/v1/projects/demo-password-vault/accounts",
                    "http://127.0.0.1:8187/emulator/v1/projects/demo-password-vault/databases/(default)/documents"):
        urlopen(Request(address, headers={"Authorization": "Bearer owner"}, method="DELETE"), timeout=30).close()
running = None


def start_again():
    if resumed == running:
        print(f"{running} froze twice", flush=True)
        os._exit(1)
    print(f"Starting {running} again with a fresh browser", flush=True)
    os._exit(subprocess.run([sys.executable, *sys.argv], env={**os.environ, "HIRZ_E2E_RESUME": running}).returncode)


def run_check(name):
    global running
    running = name
    started = time.monotonic()
    check = CHECKS[name]
    if callable(check):
        check()
    else:
        script, *options = check
        command = [sys.executable, str(ROOT / "web/tests/freeze.py"), str(ROOT / "web/tests" / script), *options]
        done = subprocess.run(command)
        if done.returncode == freeze.FROZEN:
            print(f"Starting {name} again with a fresh browser", flush=True)
            subprocess.run(command, check=True)
        else:
            done.check_returncode()
    print(f"Check passed: {name} ({time.monotonic() - started:.0f} s)", flush=True)


freeze.guard(start_again)
with ExitStack() as stack:
    local_url = stack.enter_context(serve(ROOT / "dist"))
    sync_url = stack.enter_context(serve(ROOT / "dist-emulator", emuls=True))
    runner = stack.enter_context(sync_playwright())
    browser = runner.chromium.launch(executable_path=os.getenv("HIRZ_CHROMIUM"))
    for name in names:
        if callable(CHECKS[name]):
            run_check(name)
    browser.close()

for name in names:
    if not callable(CHECKS[name]):
        run_check(name)
print(f"{len(names)} of {len(CHECKS)} browser checks ran and passed", flush=True)
