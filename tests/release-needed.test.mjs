import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/release-needed.sh', import.meta.url));

/** A repository whose first commit is the release v1.0.0. */
function repository(t) {
  const directory = mkdtempSync(join(tmpdir(), 'release-needed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (...files) => {
    for (const file of files) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      writeFileSync(join(directory, file), `${Math.random()}`);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'Change');
  };
  git('init', '-q', '-b', 'main');
  commit('web/src/app.js', 'web/tests/app.py');
  git('tag', 'v1.0.0');
  const needed = (...args) => execFileSync('bash', [script, ...args], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return { git, commit, needed: (tag = 'v1.0.0') => needed(tag), run: needed };
}

test('only tests and documents need no release', t => {
  const { commit, needed } = repository(t);
  commit('tests/one.test.mjs', 'web/tests/app.py', 'docs/HANDOFF.md', 'README.md', 'AGENTS.md', 'docs/خطة.md');
  assert.equal(needed(), 'false');
});

test('every other file needs a release, also next to a test', t => {
  for (const file of ['web/src/app.js', 'web/index.html', 'android/app/build.gradle', 'src-tauri/src/main.rs', 'package-lock.json',
    'firestore.rules', '.github/workflows/ci-release.yml', 'crates/vault-wasm/data/README.md', 'extension/docs/page.html', 'scripts/build-web.mjs']) {
    const { commit, needed } = repository(t);
    commit('tests/one.test.mjs', file);
    assert.equal(needed(), 'true', file);
  }
});

test('an earlier change that was never released is not lost behind a later test', t => {
  const { commit, needed } = repository(t);
  commit('web/src/app.js');
  commit('tests/one.test.mjs');
  assert.equal(needed(), 'true');
});

test('a change that was taken back again still needs a release', t => {
  const { git, commit, needed } = repository(t);
  commit('web/src/app.js');
  git('-c', 'core.editor=true', 'revert', '--no-edit', 'HEAD');
  assert.equal(needed(), 'true');
});

test('a file that moves from the app to the tests needs a release', t => {
  const { git, commit, needed } = repository(t);
  git('mv', 'web/src/app.js', 'web/tests/app.js');
  commit();
  assert.equal(needed(), 'true');
});

test('a merge counts what it brings to main, not what its old branch is missing', t => {
  const { git, commit, needed } = repository(t);
  git('checkout', '-q', '-b', 'old-branch');
  commit('tests/one.test.mjs');
  git('checkout', '-q', 'main');
  commit('web/src/app.js');
  git('tag', 'v1.0.1');
  git('merge', '-q', '--no-ff', '--no-edit', 'old-branch');
  assert.equal(needed('v1.0.1'), 'false');
  assert.equal(needed('v1.0.0'), 'true');
  git('checkout', '-q', '-b', 'app-branch');
  commit('web/index.html');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'app-branch');
  assert.equal(needed('v1.0.1'), 'true');
});

test('when in doubt there is a release', t => {
  const { needed, run } = repository(t);
  assert.equal(needed(), 'true'); // Nothing changed, for example when a run is started again.
  assert.equal(needed('v9.9.9'), 'true');
  assert.equal(run(), 'true');
});

test('the workflow publishes unless the answer is a clear no', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci-release.yml', import.meta.url), 'utf8');
  const job = name => workflow.match(new RegExp(`^  ${name}:\\n(?:(?:    .*)?\\n)+`, 'm'))[0];
  for (const name of ['deploy_web', 'build_windows', 'build_android', 'release', 'unpublished']) {
    assert.match(job(name), /^ {4}needs: \[.*\brelease_needed\b.*\]$/m, name);
    assert.match(job(name), /^ {4}if: .*needs\.release_needed\.outputs\.needed != 'false'/m, name);
  }
  // The checks run on every change.
  for (const name of ['verify', 'browser_tests', 'core_tests', 'audit', 'test_windows', 'windows_tests', 'windows_installer']) {
    assert.doesNotMatch(job(name), /release_needed/, name);
  }
});
