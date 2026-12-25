import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const emulator = process.argv.includes('--emulators');
const allowedFields = ['apiKey', 'authDomain', 'projectId', 'appId', 'storageBucket', 'messagingSenderId', 'measurementId'];
const options = emulator ? { apiKey: 'demo-api-key', authDomain: 'demo-password-vault.firebaseapp.com',
  projectId: 'demo-password-vault', appId: '1:123456789:web:abc123' }
  : process.env.FIREBASE_WEB_CONFIG ? JSON.parse(process.env.FIREBASE_WEB_CONFIG)
  : process.argv.includes('--production') ? JSON.parse(await readFile('web/firebase.production.json', 'utf8')) : null;
if (process.env.FIREBASE_PROJECT_ID && !emulator && options?.projectId !== process.env.FIREBASE_PROJECT_ID) {
  throw new Error('The Firebase Web SDK project does not match the deployment target.');
}
if (options) {
  const keys = Object.keys(options);
  if (keys.some(key => !allowedFields.includes(key) || typeof options[key] !== 'string') ||
    ['apiKey', 'projectId', 'appId'].some(key => !options[key])) {
    throw new Error('FIREBASE_WEB_CONFIG must contain only Firebase Web SDK options.');
  }
}

// New file names make browsers and installed web apps load a new logo.
const appIcons = ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-192.png', 'icon-512.png',
  'icon-maskable-192.png', 'icon-maskable-512.png', 'apple-touch-icon.png'];

const staging = await mkdtemp(resolve('.web-build-'));
const assets = join(staging, 'assets');
try {
  await mkdir(assets);
  await build({
    entryPoints: ['web/src/app.js', 'web/src/auth.js'], bundle: true, splitting: true, minify: true,
    format: 'esm', outdir: assets, target: ['es2022'], legalComments: 'linked',
    plugins: [{
      name: 'firebase-web-config',
      setup(plugin) {
        plugin.onLoad({ filter: /web[\\/]src[\\/]config\.js$/ }, () => ({
          contents: `export const firebaseOptions = ${JSON.stringify(options)};
export const useEmulators = ${emulator};`, loader: 'js',
        }));
      },
    }],
  });
  await build({
    entryPoints: ['web/src/crypto/worker.js'], bundle: true, format: 'esm', minify: true,
    outfile: join(assets, 'worker.js'), target: ['es2022'], legalComments: 'linked',
  });
  await cp('web/wasm/vault_bg.wasm', join(assets, 'vault_bg.wasm'));
  await cp('web/style.css', join(assets, 'style.css'));
  for (const icon of await readdir('web/icons/ui')) {
    await cp(join('web/icons/ui', icon), join(assets, icon));
  }
  await mkdir(join(staging, 'icons'));
  for (const icon of appIcons) await cp(join('web/icons', icon), join(staging, 'icons', icon));
  await cp('web/icons/logo/icon.svg', join(staging, 'icons', 'logo.svg'));
  const icons = [...appIcons, 'logo.svg'].map(icon => `icons/${icon}`);
  await cp('web/manifest.webmanifest', join(staging, 'manifest.webmanifest'));

  // The app and the sign-in page show the same forms.
  const signInForms = await readFile('web/sign-in-forms.html', 'utf8');
  const [html, auth] = await Promise.all(['web/index.html', 'web/auth.html'].map(async name =>
    (await readFile(name, 'utf8')).replace('<!-- sign-in-forms -->', signInForms.trim())));
  const sw = await readFile('web/sw.js', 'utf8');
  const hash = createHash('sha256').update(html).update(auth).update(sw);
  const assetsList = (await readdir(assets)).sort();
  for (const name of assetsList) hash.update(name).update(await readFile(join(assets, name)));
  for (const name of ['manifest.webmanifest', ...icons]) {
    hash.update(await readFile(join(staging, name)));
  }
  const version = hash.digest('hex').slice(0, 16);
  const prefix = `assets/${version}`;
  await rename(assets, join(staging, 'versioned'));
  await mkdir(assets);
  await rename(join(staging, 'versioned'), join(staging, prefix));
  await writeFile(join(staging, 'index.html'), html.replaceAll('__ASSETS__', prefix));
  await writeFile(join(staging, 'auth.html'), auth.replaceAll('__ASSETS__', prefix));
  const shell = ['index.html', 'auth.html', 'manifest.webmanifest', ...icons,
    ...assetsList.map(name => `${prefix}/${name}`)];
  await writeFile(join(staging, 'sw.js'), sw.replace('__CACHE__', `hirz-shell-${version}`)
    .replace('__SHELL__', 'index.html').replace('__PRECACHE__', JSON.stringify(shell)));
  const output = emulator ? 'dist-emulator' : 'dist';
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);
  console.log(`Built ${output}/ (${version})`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
