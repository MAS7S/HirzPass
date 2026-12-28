import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readGoogleClientId } from './extension-google-client.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const emulator = process.argv.includes('--emulators');
const allowedFields = [
  'apiKey',
  'authDomain',
  'projectId',
  'appId',
  'storageBucket',
  'messagingSenderId',
  'measurementId',
];

const options = emulator
  ? {
      apiKey: 'demo-api-key',
      authDomain: 'demo-password-vault.firebaseapp.com',
      projectId: 'demo-password-vault',
      appId: '1:123456789:web:abc123',
    }
  : process.env.FIREBASE_WEB_CONFIG
    ? JSON.parse(process.env.FIREBASE_WEB_CONFIG)
    : JSON.parse(await readFile('extension/firebase.production.json', 'utf8'));

const rawExtensionApiKey = (process.env.HIRZ_EXTENSION_FIREBASE_API_KEY ?? process.env.FIREBASE_EXTENSION_API_KEY ?? '').trim();
if (rawExtensionApiKey && !emulator) {
  if (!/^AIza[0-9A-Za-z_-]{20,}$/.test(rawExtensionApiKey)) {
    throw new Error('HIRZ_EXTENSION_FIREBASE_API_KEY must be a valid Firebase Web API key.');
  }
  options.apiKey = rawExtensionApiKey;
}

if (process.env.FIREBASE_PROJECT_ID && !emulator && options?.projectId !== process.env.FIREBASE_PROJECT_ID) {
  throw new Error('The Firebase Web SDK project does not match the deployment target.');
}

if (options) {
  const keys = Object.keys(options);
  if (
    keys.some(key => !allowedFields.includes(key) || typeof options[key] !== 'string') ||
    ['apiKey', 'projectId', 'appId'].some(key => !options[key])
  ) {
    throw new Error('FIREBASE_WEB_CONFIG must contain only Firebase Web SDK options.');
  }
}

const googleClientId = await readGoogleClientId();

const firebaseConfigPlugin = {
  name: 'firebase-web-config',
  setup(plugin) {
    plugin.onLoad({ filter: /extension[\\/]src[\\/]core[\\/]config\.js$/ }, () => ({
      contents: `export const firebaseOptions = ${JSON.stringify(options)};\nexport const useEmulators = ${emulator};\nexport const googleClientId = ${JSON.stringify(googleClientId)};\n`,
      loader: 'js',
    }));
  },
};

const staging = await mkdtemp(resolve('.extension-build-'));
try {
  await build({
    entryPoints: {
      background: 'extension/src/background/index.js',
      popup: 'extension/src/popup/index.js',
      vault: 'extension/src/vault/index.js',
      passkey: 'extension/src/content/passkey-prompt.js',
      offscreen: 'extension/src/offscreen/index.js',
      'unlock-bridge': 'extension/src/bridge/index.js',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    outdir: staging,
    target: ['es2022'],
    legalComments: 'linked',
    plugins: [firebaseConfigPlugin],
  });

  await build({
    entryPoints: {
      content: 'extension/src/content/index.js',
      'passkey-main': 'extension/src/content/passkey-main.js',
      'passkey-bridge': 'extension/src/content/passkey-bridge.js',
    },
    bundle: true,
    minify: true,
    format: 'iife',
    outdir: staging,
    target: ['es2022'],
    legalComments: 'linked',
  });

  if (!(await readFile(join(staging, 'background.js'), 'utf8')).includes(googleClientId)) {
    throw new Error('The built extension does not contain the Google OAuth client ID.');
  }

  await cp('extension/passkey.html', join(staging, 'passkey.html'));
  await cp('extension/passkey.css', join(staging, 'passkey.css'));
  await cp('extension/manifest.json', join(staging, 'manifest.json'));
  if (emulator) {
    // Only the test build may reach the local Firebase emulators.
    const manifest = await readFile('extension/manifest.json', 'utf8');
    await writeFile(join(staging, 'manifest.json'),
      manifest.replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:9099 http://127.0.0.1:8187"));
  }
  await cp('extension/popup.html', join(staging, 'popup.html'));
  await cp('extension/popup.css', join(staging, 'popup.css'));
  await cp('extension/vault.html', join(staging, 'vault.html'));
  await cp('extension/vault.css', join(staging, 'vault.css'));
  await cp('extension/offscreen.html', join(staging, 'offscreen.html'));
  await cp('extension/unlock-bridge.html', join(staging, 'unlock-bridge.html'));
  await cp('web/wasm/vault_bg.wasm', join(staging, 'vault_bg.wasm'));

  await mkdir(join(staging, 'icons'), { recursive: true });
  for (const icon of ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png']) {
    await cp(join('web/icons', icon), join(staging, 'icons', icon));
  }
  await cp('web/icons/logo/icon.svg', join(staging, 'icons', 'logo.svg'));
  // The pages use the drawings of the app itself. Every one they name is copied, and a missing one stops the build.
  const pages = await Promise.all(['popup.html', 'popup.css', 'vault.html', 'vault.css'].map(file => readFile(join('extension', file), 'utf8')));
  const drawings = new Set(pages.join('\n').match(/(?<=icons\/)(?!logo\b)[\w-]+(?=\.svg)/g));
  await Promise.all([...drawings].map(name => cp(join('web/icons/ui', `${name}.svg`), join(staging, 'icons', `${name}.svg`))));

  const output = emulator ? 'dist-extension-emulator' : 'dist-extension';
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);
  console.log(`Built ${output}/`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
