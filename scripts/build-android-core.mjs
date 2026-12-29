// Builds crates/hirz-android, the shared vault core, for every kind of Android processor that the app supports.
// Gradle and GitHub both use it. It needs the pinned NDK and these Rust targets:
//   rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
//
// Usage: node scripts/build-android-core.mjs OUTPUT_FOLDER [ANDROID_SDK_FOLDER]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NDK = '28.2.13676358';
const LIBRARY = 'libhirz_android.so';
const PAGE = 16 * 1024; // Newer 64-bit phones use memory pages of this size, and refuse a library made for smaller ones.
const TARGETS = [
  { abi: 'arm64-v8a', rust: 'aarch64-linux-android', clang: 'aarch64-linux-android' },
  { abi: 'armeabi-v7a', rust: 'armv7-linux-androideabi', clang: 'armv7a-linux-androideabi' },
  { abi: 'x86_64', rust: 'x86_64-linux-android', clang: 'x86_64-linux-android' },
];

const fail = text => { console.error(text); process.exit(1); };
const root = fileURLToPath(new URL('..', import.meta.url));
const [output, sdk = process.env.ANDROID_HOME] = process.argv.slice(2);
if (!output || !sdk) fail('Usage: node scripts/build-android-core.mjs OUTPUT_FOLDER [ANDROID_SDK_FOLDER]');

const tools = join(sdk, 'ndk', NDK, 'toolchains', 'llvm', 'prebuilt');
if (!existsSync(tools)) fail(`Install the Android NDK ${NDK}. It is not in ${sdk}.`);
const bin = join(tools, readdirSync(tools)[0], 'bin');
const minSdk = /minSdkVersion = (\d+)/.exec(readFileSync(join(root, 'android/variables.gradle'), 'utf8'))[1];

/** The smallest alignment of the loaded parts of a 64-bit little-endian ELF file. */
function alignment(path) {
  const file = readFileSync(path);
  const [start, size, count] = [Number(file.readBigUInt64LE(32)), file.readUInt16LE(54), file.readUInt16LE(56)];
  const parts = Array.from({ length: count }, (_, at) => start + at * size).filter(at => file.readUInt32LE(at) === 1);
  return Math.min(...parts.map(at => Number(file.readBigUInt64LE(at + 48))));
}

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
  if (abi.includes('64') && alignment(library) < PAGE) fail(`${abi}: ${LIBRARY} does not support memory pages of 16 KB.`);
  const folder = join(resolve(output), abi);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  copyFileSync(library, join(folder, LIBRARY));
}
