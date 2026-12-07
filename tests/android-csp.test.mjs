import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyAndroidCspAndIntegrity, computeAssetsIntegritySha256 } from '../scripts/android-csp.mjs';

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

    // Re-running must not duplicate CSP meta tags and must produce the same digest.
    const secondDigest = await applyAndroidCspAndIntegrity({ publicDir, integrityOutPath });
    assert.equal(secondDigest, firstDigest);
    const indexAfterSecond = await readFile(join(publicDir, 'index.html'), 'utf8');
    assert.equal(indexAfterSecond, indexAfterFirst);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
