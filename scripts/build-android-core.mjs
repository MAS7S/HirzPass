// Builds crates/hirz-android, the shared vault core, for every kind of Android processor that the app supports.
// Gradle and GitHub both use it. It needs the pinned NDK and these Rust targets:
//   rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
//
// Usage: node scripts/build-android-core.mjs OUTPUT_FOLDER [ANDROID_SDK_FOLDER]
//        node scripts/build-android-core.mjs --check FOLDER   Only checks the libraries of an earlier run.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPages } from './elf-pages.mjs';

const NDK = '28.2.13676358';
const LIBRARY = 'libhirz_android.so';
const TARGETS = [
  { abi: 'arm64-v8a', rust: 'aarch64-linux-android', clang: 'aarch64-linux-android' },
  { abi: 'armeabi-v7a', rust: 'armv7-linux-androideabi', clang: 'armv7a-linux-androideabi' },
  { abi: 'x86_64', rust: 'x86_64-linux-android', clang: 'x86_64-linux-android' },
];

const fail = text => { console.error(text); process.exit(1); };
const root = fileURLToPath(new URL('..', import.meta.url));

function check(library, abi) {
  try {
    // Only 64-bit phones have the larger pages.
    const file = readFileSync(library);
    if (abi.includes('64')) checkPages(file);
    else if (file.toString('latin1', 0, 5) !== '\x7fELF\x01') throw new Error('not a 32-bit library');
  } catch (error) {
    fail(`${abi}/${LIBRARY}: ${error.message}`);
  }
}

if (process.argv[2] === '--check') {
  if (!process.argv[3]) fail('Usage: node scripts/build-android-core.mjs --check FOLDER');
  for (const { abi } of TARGETS) check(join(resolve(process.argv[3]), abi, LIBRARY), abi);
  process.exit();
}

const [output, sdk = process.env.ANDROID_HOME] = process.argv.slice(2);
if (!output || !sdk) fail('Usage: node scripts/build-android-core.mjs OUTPUT_FOLDER [ANDROID_SDK_FOLDER]');

const host = { win32: 'windows-x86_64', linux: 'linux-x86_64', darwin: 'darwin-x86_64' }[process.platform];
const bin = join(sdk, 'ndk', NDK, 'toolchains', 'llvm', 'prebuilt', `${host}`, 'bin');
if (!existsSync(bin)) fail(`Install the Android NDK ${NDK}. It is not in ${sdk}.`);
const minSdk = /minSdkVersion = (\d+)/.exec(readFileSync(join(root, 'android/variables.gradle'), 'utf8'))[1];

// Always optimized: the key derivation takes far too long otherwise.
const built = join(root, 'target');
const cargo = spawnSync('cargo', ['build', '--locked', '--release', '--package', 'hirz-android', '--lib', '--target-dir', built,
  ...TARGETS.flatMap(({ rust }) => ['--target', rust])], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ...Object.fromEntries(TARGETS.map(({ rust, clang }) => [
    `CARGO_TARGET_${rust.toUpperCase().replaceAll('-', '_')}_LINKER`,
    join(bin, `${clang}${minSdk}-clang${process.platform === 'win32' ? '.cmd' : ''}`),
  ])) },
});
if (cargo.error) fail(`Could not start cargo: ${cargo.error.message}`);
if (cargo.status !== 0) process.exit(cargo.status ?? 1);

for (const { abi, rust } of TARGETS) {
  const library = join(built, rust, 'release', LIBRARY);
  check(library, abi);
  const folder = join(resolve(output), abi);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  copyFileSync(library, join(folder, LIBRARY));
}
