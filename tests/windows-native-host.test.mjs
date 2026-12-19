import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

const HOST_NAME = 'app.hirz.vault';
const REG_KEYS = [
  `Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
];

test('Rust registration, PowerShell script and installer hooks agree on host name and registry keys', async () => {
  const [rust, ps1, hooks] = await Promise.all([
    read('crates/hirz-native-host/src/registration.rs'),
    read('scripts/register-native-host.ps1'),
    read('src-tauri/nsis/installer-hooks.nsh'),
  ]);

  assert.match(rust, new RegExp(`NATIVE_HOST_NAME: &str = "${HOST_NAME.replace('.', '\\.')}"`));
  for (const key of REG_KEYS) {
    assert.ok(rust.includes(key), `registration.rs is missing ${key}`);
    assert.ok(ps1.includes(`HKCU:\\${key}`), `register-native-host.ps1 is missing HKCU:\\${key}`);
    assert.ok(hooks.includes(`DeleteRegKey HKCU "${key}"`), `installer hook does not remove ${key}`);
  }
  assert.ok(ps1.includes(`name = '${HOST_NAME}'`));
});

test('manifest location is identical in Rust and PowerShell and registration is per-user only', async () => {
  const [rust, ps1, hooks, tauri] = await Promise.all([
    read('crates/hirz-native-host/src/registration.rs'),
    read('scripts/register-native-host.ps1'),
    read('src-tauri/nsis/installer-hooks.nsh'),
    read('src-tauri/tauri.conf.json'),
  ]);

  assert.ok(rust.includes('.join(NATIVE_HOST_NAME)') && rust.includes('.join("native-host")'));
  assert.ok(rust.includes('"hirz-native-host.json"'));
  assert.ok(ps1.includes(`'${HOST_NAME}\\native-host'`));
  assert.ok(ps1.includes("'hirz-native-host.json'"));

  const config = JSON.parse(tauri);
  assert.equal(config.identifier, HOST_NAME);
  assert.equal(config.bundle.windows.nsis.installMode, 'currentUser');
  assert.equal(config.bundle.resources['../target/release/hirz-native-host.exe'], 'hirz-native-host.exe');
  assert.match(config.build.beforeBuildCommand, /cargo build --release -p hirz-native-host/);

  for (const text of [rust, ps1, hooks]) {
    assert.ok(!/HKLM|HKEY_LOCAL_MACHINE/.test(text), 'native host must never be registered machine-wide');
  }
});

test('installer registers the bundled host after install and cleans up registry keys on uninstall', async () => {
  const hooks = await read('src-tauri/nsis/installer-hooks.nsh');
  const post = hooks.match(/NSIS_HOOK_POSTINSTALL[\s\S]*?!macroend/)?.[0] ?? '';
  assert.match(post, /IfFileExists "\$INSTDIR\\hirz-native-host\.exe"/);
  assert.match(post, /"\$INSTDIR\\hirz-native-host\.exe" --register/);
  assert.match(post, /--legacy-manifest "\$INSTDIR\\hirz-native-host\.json"/);
  assert.ok(/NSIS_HOOK_POSTUNINSTALL/.test(hooks));
});

test('host CLI accepts the flags the installer and script rely on', async () => {
  const main = await read('crates/hirz-native-host/src/main.rs');
  for (const flag of ['--register', '--legacy-manifest', '--extension-id']) {
    assert.ok(main.includes(`"${flag}"`), `main.rs no longer handles ${flag}`);
  }
});

test('PowerShell script only accepts well-formed extension IDs and never widens origins to non-extension schemes', async () => {
  const ps1 = await read('scripts/register-native-host.ps1');
  assert.ok(ps1.includes("[ValidatePattern('^$|^[a-p]{32}$')]"));
  assert.ok(ps1.includes("if ($trimmed.StartsWith('chrome-extension://'))"));
  assert.ok(ps1.includes("elseif ($trimmed.Contains('://'))"));
  assert.ok(ps1.includes('chrome-extension://$host/'));
});

test('extension declares nativeMessaging and the host manifest name matches what the extension connects to', async () => {
  const [manifest, background] = await Promise.all([
    read('extension/manifest.json').then(JSON.parse),
    read('extension/src/background/index.js'),
  ]);
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.ok(background.includes(`'${HOST_NAME}'`) || background.includes(`"${HOST_NAME}"`));
});
