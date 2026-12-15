import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyAndroidCspAndIntegrity, computeAssetsIntegritySha256 } from '../scripts/android-csp.mjs';
import { androidIconPackage, providerSiteIcon, safeWebsite } from '../web/src/site-icons.js';

const KNOWN_VECTOR_SHA256 = '80dafcfe522704aa357755595147291b2bca9d3ccc9330398bae601d53411e45';

test('computeAssetsIntegritySha256 matches hardcoded framed SHA-256 vector and skips AAPT2 ignored entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hirz-assets-test-'));
  try {
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'a.txt'), 'hello', 'utf8');
    await writeFile(join(dir, 'sub', 'b.bin'), Buffer.from([0x00, 0x01, 0xff]));

    // AAPT2 ignoreAssetsPattern entries and empty directories must not alter the digest.
    await mkdir(join(dir, '.git'), { recursive: true });
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(join(dir, '.svn'), { recursive: true });
    await writeFile(join(dir, '.svn', 'entries'), 'ignored');
    await mkdir(join(dir, 'CVS'), { recursive: true });
    await writeFile(join(dir, 'CVS', 'Root'), 'ignored');
    await mkdir(join(dir, 'empty-dir'), { recursive: true });
    await writeFile(join(dir, '.DS_Store'), 'junk');
    await writeFile(join(dir, '.hidden'), 'junk');
    await writeFile(join(dir, 'Thumbs.db'), 'junk');
    await writeFile(join(dir, 'Picasa.ini'), 'junk');
    await writeFile(join(dir, 'vssver.scc'), 'junk');
    await writeFile(join(dir, 'a.txt~'), 'backup');

    const digest = await computeAssetsIntegritySha256(dir);
    assert.equal(digest, KNOWN_VECTOR_SHA256);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('computeAssetsIntegritySha256 sorts paths lexicographically by UTF-16 code unit', async () => {
  const dirA = await mkdtemp(join(tmpdir(), 'hirz-sort-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'hirz-sort-b-'));
  try {
    // '-' (45) < '/' (47) and 'B' (66) < 'a' (97) in UTF-16 code units.
    for (const dir of [dirA, dirB]) {
      await mkdir(join(dir, 'assets'), { recursive: true });
      await mkdir(join(dir, 'assets-2'), { recursive: true });
    }
    await writeFile(join(dirA, 'assets', 'z.js'), '1');
    await writeFile(join(dirA, 'assets-2', 'z.js'), '2');
    await writeFile(join(dirA, 'B.txt'), '3');
    await writeFile(join(dirA, 'a.txt'), '4');

    await writeFile(join(dirB, 'a.txt'), '4');
    await writeFile(join(dirB, 'B.txt'), '3');
    await writeFile(join(dirB, 'assets-2', 'z.js'), '2');
    await writeFile(join(dirB, 'assets', 'z.js'), '1');

    assert.equal(
      await computeAssetsIntegritySha256(dirA),
      await computeAssetsIntegritySha256(dirB),
    );
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('applyAndroidCspAndIntegrity injects CSP once and writes assets-integrity.sha256', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hirz-csp-apply-'));
  const publicDir = join(dir, 'public');
  const integrityOutPath = join(dir, 'assets-integrity.sha256');
  try {
    await mkdir(publicDir, { recursive: true });
    await writeFile(join(publicDir, 'index.html'), '<!doctype html><html><head><title>Hirz</title></head><body></body></html>');
    await writeFile(join(publicDir, 'auth.html'), '<!doctype html><html><head><title>Auth</title></head><body></body></html>');

    const firstDigest = await applyAndroidCspAndIntegrity({ publicDir, integrityOutPath });
    assert.match(firstDigest, /^[0-9a-f]{64}$/);
    const written = await readFile(integrityOutPath, 'utf8');
    assert.equal(written, `${firstDigest}\n`);

    const indexAfterFirst = await readFile(join(publicDir, 'index.html'), 'utf8');
    const authAfterFirst = await readFile(join(publicDir, 'auth.html'), 'utf8');
    assert.equal(indexAfterFirst.match(/http-equiv="Content-Security-Policy"/g)?.length, 1);
    assert.equal(authAfterFirst.match(/http-equiv="Content-Security-Policy"/g)?.length, 1);
    for (const html of [indexAfterFirst, authAfterFirst]) {
      const directives = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1].split('; ');
      assert.deepEqual(directives.filter(value => value.startsWith('img-src ')), [
        "img-src 'self' data: https://icons.duckduckgo.com/ip3/",
      ]);
      for (const directive of ["default-src 'none'", "script-src https://localhost/assets/ 'wasm-unsafe-eval'",
        'worker-src https://localhost/assets/', "object-src 'none'", "frame-src 'none'", "base-uri 'none'"]) {
        assert.ok(directives.includes(directive), directive);
      }
      assert.equal(directives.filter(value => value.includes('icons.duckduckgo.com')).length, 1);
    }

    // Re-running must not duplicate CSP meta tags and must produce the same digest.
    const secondDigest = await applyAndroidCspAndIntegrity({ publicDir, integrityOutPath });
    assert.equal(secondDigest, firstDigest);
    const indexAfterSecond = await readFile(join(publicDir, 'index.html'), 'utf8');
    assert.equal(indexAfterSecond, indexAfterFirst);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('website icons send only the normalized hostname to the HTTPS provider', () => {
  for (const address of ['  Login.Example.com:8443/path?token=secret#account  ',
    '//login.example.com/path', 'http://login.example.com/', 'https://login.example.com/']) {
    assert.equal(providerSiteIcon(safeWebsite(address)), 'https://icons.duckduckgo.com/ip3/login.example.com.ico');
  }
  assert.equal(safeWebsite('exämple.com').hostname, 'xn--exmple-cua.com');
  for (const address of ['https://user:secret@example.com/', 'javascript:alert(1)', 'data:image/png,icon', 'Example App']) {
    assert.equal(safeWebsite(address), undefined);
  }
});

test('Android credential URLs identify packages independently of website URLs', () => {
  for (const address of ['android://com.example.app/', 'ANDROID://aBc_9-0=@com.example.app/path',
    'android://ab+c/def==@com.example.app/']) {
    assert.equal(androidIconPackage(address), 'com.example.app');
    assert.equal(safeWebsite(address), undefined);
  }
  for (const address of ['https://com.example.app', 'android://', 'android://com.example:443/', 'android://com.example%2eapp/']) {
    assert.equal(androidIconPackage(address), undefined);
  }
});

test('firebase hosting and Tauri desktop enforce hardened CSP and security headers', async () => {
  const firebase = JSON.parse(await readFile('firebase.json', 'utf8'));
  const tauri = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));

  const [rootRule, authRule] = firebase.hosting.headers;
  assert.equal(rootRule.source, '**');
  assert.equal(authRule.source, '/auth.html');
  assert.equal(rootRule.headers[0].key, 'Content-Security-Policy');
  assert.equal(authRule.headers[0].key, 'Content-Security-Policy');

  const rootHeaders = new Map(rootRule.headers.map(h => [h.key, h.value]));
  const rootDirectives = rootHeaders.get('Content-Security-Policy').split('; ');
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]) {
    assert.ok(rootDirectives.includes(directive), `firebase.json missing ${directive}`);
  }
  assert.ok(rootHeaders.get('Content-Security-Policy').includes("connect-src 'self'"));
  assert.equal(rootHeaders.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(rootHeaders.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
  assert.match(rootHeaders.get('Strict-Transport-Security'), /max-age=\d+.*includeSubDomains/);
  assert.ok(rootHeaders.get('Permissions-Policy').includes('camera=(self)'));
  assert.ok(rootHeaders.get('Permissions-Policy').includes('microphone=()'));

  const authHeaders = new Map(authRule.headers.map(h => [h.key, h.value]));
  assert.ok(authHeaders.get('Content-Security-Policy').includes("connect-src 'self'"));
  assert.ok(authHeaders.get('Content-Security-Policy').includes('frame-src '));
  assert.equal(authHeaders.get('Cross-Origin-Opener-Policy'), 'same-origin-allow-popups');

  const tauriDirectives = tauri.app.security.csp.split('; ');
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ]) {
    assert.ok(tauriDirectives.includes(directive), `tauri.conf.json missing ${directive}`);
  }
  assert.ok(!tauriDirectives.some(d => d.startsWith('worker-src ') && d.includes('blob:')));
  assert.ok(!tauriDirectives.some(d => d.startsWith('img-src ') && d.includes('blob:')));
  assert.equal(tauri.app.security.headers['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(tauri.app.security.headers['X-Content-Type-Options'], 'nosniff');
  assert.ok(tauri.app.security.headers['Permissions-Policy'].includes('camera=(self)'));
  const tauriSchema = JSON.parse(await readFile('node_modules/@tauri-apps/cli/config.schema.json', 'utf8'));
  const allowedHeaderKeys = Object.keys(tauriSchema.definitions.HeaderConfig.properties);
  for (const key of Object.keys(tauri.app.security.headers)) {
    assert.ok(allowedHeaderKeys.includes(key), `Unsupported Tauri HeaderConfig key: ${key}`);
  }
});
