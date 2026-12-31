import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

// The popup and the full page are the pages of the app itself. Only these parts are the extension's own.
const root = file => resolve(file);
const ownParts = new Map([
  ['web/src/host.js', 'extension/src/app/host.js'],
  ['web/src/crypto/session.js', 'extension/src/app/crypto-session.js'],
  ['web/src/crypto/passkey.js', 'extension/src/app/passkey.js'],
  ['web/src/storage/vault-store.js', 'extension/src/app/vault-store.js'],
].map(pair => pair.map(root)));

/** Changes a text of the app that must be there. If the app changes it, the build stops instead of going on without it. */
function replaceOnce(text, from, to, file) {
  if (text.split(from).length !== 2) throw new Error(`${file} no longer contains "${from}" once.`);
  return text.replace(from, () => to);
}

const appPartsPlugin = {
  name: 'extension-app-parts',
  setup(plugin) {
    plugin.onResolve({ filter: /^firebase\/auth$/ }, () => ({ path: root('extension/src/app/firebase-auth.js') }));
    plugin.onResolve({ filter: /^\.{1,2}\/.*\.js(\?original)?$/ }, ({ path, resolveDir }) => {
      const original = path.endsWith('?original');
      const file = resolve(resolveDir, path.replace('?original', ''));
      const own = !original && ownParts.get(file);
      return own || original ? { path: own || file } : undefined;
    });
    plugin.onLoad({ filter: /web[\\/]src[\\/]config\.js$/ }, () => ({
      contents: `export const firebaseOptions = ${JSON.stringify(options)};\nexport const useEmulators = ${emulator};\n`, loader: 'js',
    }));
    plugin.onLoad({ filter: /web[\\/]src[\\/]auth\.js$/ }, async ({ path }) => ({
      contents: `import { host } from './host.js';\n${replaceOnce(await readFile(path, 'utf8'), "location.replace('./')", 'location.replace(host.home)', path)}
// The popup closed while Google's window was open. Its answer is here, so the sign-in goes on.
if (await host.googleWaiting()) document.getElementById('google-sign-in').click();
`,
      loader: 'js',
    }));
  },
};

// The background worker runs the operations of the app's key worker on the vault that its session manager has open.
const keyWorkerPlugin = {
  name: 'extension-key-worker',
  setup(plugin) {
    plugin.onLoad({ filter: /extension[\\/]src[\\/]core[\\/]app-vault\.js$/ }, async () => {
      const file = 'web/src/crypto/worker.js';
      const source = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
      const [body, handler] = replaceOnce(source, 'const ready = init();\n', '', file).split('self.onmessage = ');
      if (!handler) throw new Error(`${file} no longer ends with its message handler.`);
      return {
        contents: `${body}
export { operations };
/** Uses the vault that is open now. The text of the one before it is forgotten, and its owner locks it. */
export function adopt(next) {
  if (vault === next) return;
  list?.free();
  list = undefined;
  listed = [];
  vault = next;
}
`, loader: 'js', resolveDir: root('web/src/crypto'),
      };
    });
  },
};

const staging = await mkdtemp(resolve('.extension-build-'));
try {
  await build({
    entryPoints: {
      background: 'extension/src/background/index.js',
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
    plugins: [firebaseConfigPlugin, keyWorkerPlugin],
  });

  const assets = join(staging, 'assets/app');
  await build({
    entryPoints: ['web/src/app.js', 'web/src/auth.js'], bundle: true, splitting: true, minify: true,
    format: 'esm', outdir: assets, target: ['es2022'], legalComments: 'linked', plugins: [appPartsPlugin],
  });
  await build({
    entryPoints: ['web/src/crypto/worker.js'], bundle: true, format: 'esm', minify: true,
    outfile: join(assets, 'worker.js'), target: ['es2022'], legalComments: 'linked',
  });
  await cp('web/wasm/vault_bg.wasm', join(assets, 'vault_bg.wasm'));
  await cp('web/style.css', join(assets, 'style.css'));
  await cp('extension/app.css', join(assets, 'extension.css'));
  for (const icon of await readdir('web/icons/ui')) await cp(join('web/icons/ui', icon), join(assets, icon));
  const signInForms = await readFile('web/sign-in-forms.html', 'utf8');
  const pageOf = async (name, inPopup) => {
    let html = (await readFile(name, 'utf8')).replaceAll('\r\n', '\n').replace('<!-- sign-in-forms -->', signInForms.trim());
    html = html.replace(/ *<link rel="(?:manifest|apple-touch-icon)"[^>]*>\n/g, '');
    html = replaceOnce(html, '<link rel="stylesheet" href="./__ASSETS__/style.css">',
      '<link rel="stylesheet" href="./__ASSETS__/style.css">\n  <link rel="stylesheet" href="./__ASSETS__/extension.css">', name);
    if (inPopup) html = replaceOnce(html, '<html ', '<html class="extension-popup" ', name);
    return html.replaceAll('__ASSETS__', 'assets/app');
  };
  await writeFile(join(staging, 'popup.html'), await pageOf('web/index.html', true));
  await writeFile(join(staging, 'vault.html'), await pageOf('web/index.html', false));
  await writeFile(join(staging, 'auth.html'), await pageOf('web/auth.html', false));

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
  await cp('extension/offscreen.html', join(staging, 'offscreen.html'));
  await cp('extension/unlock-bridge.html', join(staging, 'unlock-bridge.html'));

  // The background worker reads which websites share their passkeys. A policy cannot limit that to one address when the
  // server redirects it, so the pages, which never need it, cannot ask for it themselves. Files that are no page, such as
  // the icons, still have the policy of the manifest.
  const { content_security_policy: policy } = JSON.parse(await readFile(join(staging, 'manifest.json'), 'utf8'));
  const allowed = /connect-src [^;]*/.exec(policy.extension_pages)[0];
  const forPages = replaceOnce(allowed, ' https://*/.well-known/webauthn', '', 'extension/manifest.json');
  for (const name of (await readdir(staging)).filter(name => name.endsWith('.html'))) {
    const html = (await readFile(join(staging, name), 'utf8')).replaceAll('\r\n', '\n');
    await writeFile(join(staging, name), replaceOnce(html, '<head>\n',
      `<head>\n  <meta http-equiv="Content-Security-Policy" content="${forPages}">\n`, name));
  }
  await cp('web/wasm/vault_bg.wasm', join(staging, 'vault_bg.wasm'));

  await mkdir(join(staging, 'icons'), { recursive: true });
  for (const icon of ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png']) {
    await cp(join('web/icons', icon), join(staging, 'icons', icon));
  }
  await cp('web/icons/logo/icon.svg', join(staging, 'icons', 'logo.svg'));
  const output = emulator ? 'dist-extension-emulator' : 'dist-extension';
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);
  console.log(`Built ${output}/`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
