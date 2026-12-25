import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
    const subkey = key.replace(/^Software\\/, '');
    assert.ok(ps1.includes(`'${subkey}'`), `register-native-host.ps1 is missing ${subkey}`);
    assert.ok(hooks.includes(`DeleteRegKey HKCU "${key}"`), `installer hook does not remove ${key}`);
  }
  assert.ok(ps1.includes(`name = '${HOST_NAME}'`));
  assert.ok(ps1.includes("[string]$RegistryRoot = 'HKCU:\\Software'"), 'script must default to HKCU\\Software');
  assert.ok(ps1.includes("-notmatch '^HKCU:\\\\'"), 'script must refuse registry roots outside HKCU');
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

test('installer hook checks the registration exit code and fails visibly on errors', async () => {
  const hooks = await read('src-tauri/nsis/installer-hooks.nsh');
  const post = hooks.match(/NSIS_HOOK_POSTINSTALL[\s\S]*?!macroend/)?.[0] ?? '';
  assert.match(post, /ExecWait '[^']*--register[^']*' \$0/, 'exit code must be captured');
  assert.match(post, /IfErrors /, 'a host that cannot be started must fail');
  assert.match(post, /StrCmp \$0 "0" /, 'exit code 0 (registered or pending) must succeed');
  assert.match(post, /MessageBox MB_ICONSTOP\|MB_OK [^\n]*\/SD IDOK/, 'errors need a message that never blocks silent installs');
  assert.match(post, /Abort /);
  assert.ok(post.includes('registration-status.json'), 'the message must point at the diagnostics file');
  assert.match(post, /Push \$0[\s\S]*Pop \$0/, '$0 must be preserved for the Tauri template');
});

test('host CLI accepts the flags the installer and script rely on', async () => {
  const main = await read('crates/hirz-native-host/src/main.rs');
  for (const flag of ['--register', '--legacy-manifest', '--extension-id']) {
    assert.ok(main.includes(`"${flag}"`), `main.rs no longer handles ${flag}`);
  }
});

test('PowerShell script mirrors registration.rs: real extension IDs only, pending instead of placeholders', async () => {
  const [ps1, rust] = await Promise.all([
    read('scripts/register-native-host.ps1'),
    read('crates/hirz-native-host/src/registration.rs'),
  ]);
  assert.ok(ps1.includes("-cnotmatch '^[a-p]{32}$'"), 'extension IDs must be 32 lowercase letters a-p');
  assert.ok(ps1.includes("if ($trimmed.StartsWith('chrome-extension://'))"));
  assert.ok(ps1.includes("elseif ($trimmed.Contains('://'))"));
  assert.ok(ps1.includes('chrome-extension://$id/'));
  assert.ok(!ps1.includes('chrome-extension://hirzpass/'), 'no placeholder origin may be written');
  assert.ok(!/\$host\b/i.test(ps1), '$host is a read-only automatic variable in PowerShell');
  for (const text of [ps1, rust]) {
    assert.ok(text.includes('registration-status.json'), 'both must write the same diagnostics file');
    assert.ok(text.includes('--extension-id <32-letter ID>'), 'both must give the same pending guidance');
  }
});

test('extension declares nativeMessaging and the host manifest name matches what the extension connects to', async () => {
  const [manifest, background] = await Promise.all([
    read('extension/manifest.json').then(JSON.parse),
    read('extension/src/background/index.js'),
  ]);
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.ok(background.includes(`'${HOST_NAME}'`) || background.includes(`"${HOST_NAME}"`));
});

// ---------------------------------------------------------------------------
// Behavioural checks (Windows only). They run in throwaway sandboxes: a temp
// LOCALAPPDATA, a temp install dir and a disposable HKCU\Software\HirzPassTest-*
// key that is deleted afterwards. The real browser registration is never read
// or written.
// ---------------------------------------------------------------------------

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const isWindows = process.platform === 'win32';
const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);
const ID_C = 'c'.repeat(32);
const origin = id => `chrome-extension://${id}/`;
const BROWSER_SUBKEYS = REG_KEYS.map(key => key.replace(/^Software\\/, ''));

function writeFile(path, contents) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
  return path;
}

function manifest(hostPath, origins) {
  return JSON.stringify({ name: HOST_NAME, description: 'test', path: hostPath, type: 'stdio', allowed_origins: origins });
}

function scriptSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hirz-nm-ps1-'));
  const regKey = `Software\\HirzPassTest-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    spawnSync('reg.exe', ['delete', `HKCU\\${regKey}`, '/f'], { stdio: 'ignore' });
  });
  const localAppData = join(dir, 'LocalAppData');
  mkdirSync(localAppData);
  const nativeHostDir = join(localAppData, HOST_NAME, 'native-host');
  return {
    dir,
    regKey,
    localAppData,
    hostExe: writeFile(join(dir, 'HirzPass', 'hirz-native-host.exe'), ''),
    canonical: join(nativeHostDir, 'hirz-native-host.json'),
    status: join(nativeHostDir, 'registration-status.json'),
  };
}

function runScript(box, args = []) {
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', join(repoRoot, 'scripts', 'register-native-host.ps1'),
      '-HostExePath', box.hostExe,
      '-RegistryRoot', `HKCU:\\${box.regKey}`,
      ...args,
    ],
    { env: { ...process.env, LOCALAPPDATA: box.localAppData }, encoding: 'utf8' },
  );
}

function setRegistered(box, subkey, value) {
  const r = spawnSync('reg.exe', ['add', `HKCU\\${box.regKey}\\${subkey}`, '/ve', '/d', value, '/f'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

function registered(box, subkey) {
  const r = spawnSync('reg.exe', ['query', `HKCU\\${box.regKey}\\${subkey}`, '/ve'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.match(/REG_SZ\s+(.+?)\r?\n/)?.[1] ?? null;
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const output = r => `exit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;

test('script: no valid extension ID is a clean pending registration', { skip: !isWindows && 'Windows only' }, t => {
  const box = scriptSandbox(t);
  writeFile(join(box.dir, 'HirzPass', 'hirz-native-host.json'), manifest('C:\\Old\\hirz-native-host.exe', ['chrome-extension://hirzpass/']));

  const r = runScript(box);

  assert.equal(r.status, 0, output(r));
  assert.ok(!existsSync(box.canonical), 'no manifest with a placeholder origin may be written');
  for (const subkey of BROWSER_SUBKEYS) assert.equal(registered(box, subkey), null);
  assert.ok(existsSync(join(box.dir, 'HirzPass', 'hirz-native-host.json')), 'legacy origins are kept while pending');
  const status = readJson(box.status);
  assert.equal(status.status, 'pending');
  assert.equal(status.trigger, 'script');
  assert.match(status.detail, /--extension-id <32-letter ID>/);
});

test('script: registers real IDs, keeps existing origins in order and drops placeholders', { skip: !isWindows && 'Windows only' }, t => {
  const box = scriptSandbox(t);
  const otherHost = writeFile(join(box.dir, 'Other', 'hirz-native-host.exe'), '');
  const registeredManifest = writeFile(join(box.dir, 'Other', 'hirz-native-host.json'), manifest(otherHost, [origin(ID_A)]));
  for (const subkey of BROWSER_SUBKEYS) setRegistered(box, subkey, registeredManifest);
  const sibling = writeFile(
    join(box.dir, 'HirzPass', 'hirz-native-host.json'),
    manifest(box.hostExe, ['chrome-extension://hirzpass/', origin(ID_B), 'https://evil.example/']),
  );

  const r = runScript(box, ['-ExtensionId', `${ID_C},${ID_A}`]);

  assert.equal(r.status, 0, output(r));
  const written = readJson(box.canonical);
  assert.equal(written.name, HOST_NAME);
  assert.equal(written.type, 'stdio');
  assert.equal(written.path, box.hostExe);
  assert.deepEqual(written.allowed_origins, [origin(ID_A), origin(ID_B), origin(ID_C)]);
  for (const subkey of BROWSER_SUBKEYS) assert.equal(registered(box, subkey), box.canonical);
  assert.ok(!existsSync(sibling), 'the legacy sibling manifest is removed after a successful registration');
  const status = readJson(box.status);
  assert.equal(status.status, 'registered');
  assert.ok(status.detail.includes(`replaced previous host ${otherHost}`), status.detail);
});

test('script: invalid extension IDs are rejected with exit code 2 and nothing is written', { skip: !isWindows && 'Windows only' }, t => {
  const box = scriptSandbox(t);
  for (const bad of ['hirzpass', 'A'.repeat(32), `https://${ID_A}/`]) {
    const r = runScript(box, ['-ExtensionId', bad]);
    assert.equal(r.status, 2, `${bad}: ${output(r)}`);
  }
  assert.ok(!existsSync(box.canonical));
  assert.ok(!existsSync(box.status));
  for (const subkey of BROWSER_SUBKEYS) assert.equal(registered(box, subkey), null);
});

test('script: real registration errors fail with exit code 1', { skip: !isWindows && 'Windows only' }, t => {
  const box = scriptSandbox(t);
  writeFileSync(join(box.localAppData, HOST_NAME), 'a file where the directory should be');

  const r = runScript(box, ['-ExtensionId', ID_A]);

  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /failed/);
  for (const subkey of BROWSER_SUBKEYS) assert.equal(registered(box, subkey), null);
});

function findMakensis() {
  if (process.env.MAKENSIS) return process.env.MAKENSIS;
  if (!isWindows) return null;
  const r = spawnSync('where.exe', ['makensis.exe'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null;
}

function compileNsis(makensis, script, dir) {
  const path = writeFile(join(dir, `${Math.random().toString(16).slice(2)}.nsi`), script);
  const r = spawnSync(makensis, ['/V2', '/WX', path], { encoding: 'utf8' });
  assert.equal(r.status, 0, `makensis failed:\n${r.stdout}\n${r.stderr}`);
}

const makensis = findMakensis();

// The hooks clean up the old Hirz.exe app; tests must never reach the real one.
const legacySandbox = (dir, regKey) => `!define HIRZ_LEGACY_DIR "${join(dir, 'legacy')}"
!define HIRZ_LEGACY_SHORTCUTS "${join(dir, 'legacy-menu')}"
!define HIRZ_LEGACY_UNINSTKEY "${regKey}\\Uninstall\\Hirz"
!include "${join(repoRoot, 'src-tauri', 'nsis', 'installer-hooks.nsh')}"`;

test('installer hook: succeeds on exit 0 and fails visibly on 1, 2 or any other error', { skip: !makensis && 'makensis not available (set MAKENSIS)' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hirz-nm-nsis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const instDir = join(dir, 'install');
  const fakeHost = join(dir, 'fake-host.exe');
  const installer = join(dir, 'hook-test.exe');
  mkdirSync(instDir);

  // Fake host: records its command line and exits with the code in exit-code.txt.
  compileNsis(makensis, `Unicode true
Name "fake-host"
OutFile "${fakeHost}"
RequestExecutionLevel user
SilentInstall silent
Section
  FileOpen $0 "$EXEDIR\\args.txt" w
  FileWrite $0 $CMDLINE
  FileClose $0
  StrCpy $1 0
  ClearErrors
  FileOpen $0 "$EXEDIR\\exit-code.txt" r
  IfErrors done
  FileRead $0 $1
  FileClose $0
  done:
  SetErrorLevel $1
SectionEnd
`, dir);

  // Minimal installer that runs the real hook the way Tauri's template does.
  compileNsis(makensis, `Unicode true
Name "hook-test"
OutFile "${installer}"
RequestExecutionLevel user
SilentInstall silent
InstallDir "${instDir}"
${legacySandbox(dir, `Software\\HirzPassTest-${process.pid}-hook`)}
Section Install
  SetOutPath $INSTDIR
  StrCpy $0 "kept"
  !insertmacro NSIS_HOOK_POSTINSTALL
  FileOpen $1 "$INSTDIR\\section-completed.txt" w
  FileWrite $1 $0
  FileClose $1
SectionEnd
`, dir);

  const host = join(instDir, 'hirz-native-host.exe');
  const completed = join(instDir, 'section-completed.txt');
  const install = hostExit => {
    rmSync(completed, { force: true });
    rmSync(host, { force: true });
    if (hostExit !== null) {
      writeFileSync(host, readFileSync(fakeHost));
      writeFileSync(join(instDir, 'exit-code.txt'), String(hostExit));
    }
    return spawnSync(installer, ['/S'], { encoding: 'utf8' }).status;
  };

  await t.test('exit 0 (registered or pending) completes the install', () => {
    assert.equal(install(0), 0);
    assert.equal(readFileSync(completed, 'utf8'), 'kept', '$0 must be restored after the hook');
    const args = readFileSync(join(instDir, 'args.txt'), 'utf8');
    assert.ok(args.includes(`--register --legacy-manifest "${instDir}\\hirz-native-host.json"`), args);
  });

  for (const code of [1, 2, 3]) {
    await t.test(`exit ${code} aborts the install with a non-zero result`, () => {
      assert.notEqual(install(code), 0);
      assert.ok(!existsSync(completed), 'the install must stop at the failed registration');
    });
  }

  await t.test('a bundled host that cannot be started aborts the install', () => {
    rmSync(completed, { force: true });
    writeFileSync(host, 'not an executable');
    assert.notEqual(spawnSync(installer, ['/S']).status, 0);
    assert.ok(!existsSync(completed));
  });

  await t.test('a missing bundled host is skipped', () => {
    assert.equal(install(null), 0);
    assert.ok(existsSync(completed));
  });
});

test('installer keeps the names released versions registered under', async () => {
  const config = JSON.parse(await read('src-tauri/tauri.conf.json'));
  // Both name the uninstall key, install folder and shortcuts; changing one orphans old installs.
  assert.equal(config.productName, 'HirzPass');
  assert.equal(config.identifier, HOST_NAME);
  assert.equal(config.bundle.publisher, undefined, 'a publisher would move Software\\hirz\\HirzPass');
  const workflow = await read('.github/workflows/ci-release.yml');
  assert.match(workflow, /tauri build --ci --bundles nsis --config version\.json/, 'releases need a rising version');
  assert.ok(workflow.includes('nsis/HirzPass_${env:HIRZ_VERSION}_x64-setup.exe'), 'release the installer just built');
  assert.ok(!/bundle\/nsis -Filter '\*\.exe'/.test(workflow), 'the build cache can hold older installers');
});

test('Windows icon has every size, with the blue background and clear rounded corners', async () => {
  const ico = readFileSync(new URL('../src-tauri/icons/icon.ico', import.meta.url));
  const sizes = [];
  for (let i = 0; i < ico.readUInt16LE(4); i += 1) {
    const entry = 6 + 16 * i;
    const size = ico[entry] || 256;
    const offset = ico.readUInt32LE(entry + 12);
    sizes.push(size);
    // Rows are stored from the bottom up, as blue, green, red and alpha.
    const at = (x, y) => {
      const start = offset + 40 + ((size - 1 - Math.floor(y * size)) * size + Math.floor(x * size)) * 4;
      const [blue, green, red, alpha] = ico.subarray(start, start + 4);
      return { red, green, blue, alpha };
    };
    for (const [x, y] of [[0, 0], [0.99, 0], [0, 0.99], [0.99, 0.99]]) {
      assert.ok(at(x, y).alpha < 128, `${size}px layer has a filled corner`);
    }
    const background = at(0.2, 0.2), lock = at(0.72, 0.6);
    assert.ok(background.alpha === 255 && background.blue > background.red + 80, `${size}px layer background is not blue`);
    assert.ok(Math.min(lock.red, lock.green, lock.blue) > 200 && lock.alpha === 255, `${size}px layer has no white lock`);
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
});

test('installer hook: removes the old Hirz.exe app and only its own uninstall entry', { skip: !makensis && 'makensis not available (set MAKENSIS)' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hirz-legacy-nsis-'));
  const regKey = `Software\\HirzPassTest-${process.pid}-${Date.now()}-legacy`;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    spawnSync('reg.exe', ['delete', `HKCU\\${regKey}`, '/f'], { stdio: 'ignore' });
  });
  const legacy = join(dir, 'legacy');
  const menu = join(dir, 'legacy-menu');
  const installer = join(dir, 'legacy-test.exe');
  const uninstallKey = `HKCU\\${regKey}\\Uninstall\\Hirz`;
  compileNsis(makensis, `Unicode true
Name "legacy-test"
OutFile "${installer}"
RequestExecutionLevel user
SilentInstall silent
InstallDir "${join(dir, 'install')}"
${legacySandbox(dir, regKey)}
Section Install
  SetOutPath $INSTDIR
  !insertmacro HIRZ_REMOVE_LEGACY_APP
SectionEnd
`, dir);

  const prepare = () => {
    for (const file of ['Hirz.exe', 'Uninstall.exe']) writeFile(join(legacy, file), 'old');
    writeFile(join(menu, 'Hirz.lnk'), 'old');
    assert.equal(spawnSync('reg.exe', ['add', uninstallKey, '/f']).status, 0);
  };
  const hasEntry = () => spawnSync('reg.exe', ['query', uninstallKey]).status === 0;
  const run = (...args) => assert.equal(spawnSync(installer, ['/S', ...args]).status, 0);
  const setEntry = value => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Set-ItemProperty -LiteralPath 'HKCU:\\${regKey}\\Uninstall\\Hirz' -Name UninstallString -Value '"${value}"'`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };

  await t.test('files, shortcut and own entry are removed', () => {
    prepare();
    setEntry(join(legacy, 'Uninstall.exe'));
    run();
    assert.deepEqual([existsSync(legacy), existsSync(menu), hasEntry()], [false, false, false]);
  });

  await t.test('an entry owned by another install and unknown files are kept', () => {
    prepare();
    setEntry('C:\\Elsewhere\\uninstall.exe');
    writeFile(join(legacy, 'mine.txt'), 'keep');
    run();
    assert.equal(hasEntry(), true);
    assert.ok(existsSync(join(legacy, 'mine.txt')));
    assert.ok(!existsSync(join(legacy, 'Hirz.exe')));
  });

  await t.test('nothing is removed when installing into that folder', () => {
    prepare();
    run(`/D=${legacy}`);
    assert.ok(existsSync(join(legacy, 'Uninstall.exe')));
  });
});

test('installer hook: preselects an in-place upgrade only when the version differs', { skip: !makensis && 'makensis not available (set MAKENSIS)' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hirz-upgrade-nsis-'));
  const regKey = `Software\\HirzPassTest-${process.pid}-${Date.now()}-upgrade`;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    spawnSync('reg.exe', ['delete', `HKCU\\${regKey}`, '/f'], { stdio: 'ignore' });
  });
  const installer = join(dir, 'upgrade-test.exe');
  const result = join(dir, 'choice.txt');
  compileNsis(makensis, `Unicode true
Name "upgrade-test"
OutFile "${installer}"
RequestExecutionLevel user
SilentInstall silent
${legacySandbox(dir, regKey)}
!define UNINSTKEY "${regKey}"
!define VERSION "0.2.78"
Var ExistingVersion
Var ReinstallPageCheck
!insertmacro NSIS_HOOK_PREFINISHPAGE
Section
  Call \${MUI_CUSTOMFUNCTION_GUIINIT}
  FileOpen $0 "${result}" w
  FileWrite $0 "choice=$ReinstallPageCheck"
  FileClose $0
SectionEnd
`, dir);
  for (const [installed, choice] of [[null, ''], ['0.2.78', ''], ['0.1.0', '2'], ['0.2.77', '2']]) {
    if (installed) {
      assert.equal(spawnSync('reg.exe', ['add', `HKCU\\${regKey}`, '/v', 'DisplayVersion', '/d', installed, '/f']).status, 0);
    }
    assert.equal(spawnSync(installer, ['/S']).status, 0);
    assert.equal(readFileSync(result, 'utf8'), `choice=${choice}`, `installed version ${installed}`);
  }
});
