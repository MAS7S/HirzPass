// Capacitor also runs this hook for cap sync. Scope it to the copied Android assets.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SITE_ICON_PROVIDER } from '../web/src/site-icons.js';

export function shouldIgnoreAssetEntry(name) {
  const lower = name.toLowerCase();
  return (
    name.startsWith('.') ||
    name === 'CVS' ||
    lower === '.svn' ||
    lower === '.git' ||
    lower === '.ds_store' ||
    lower === 'thumbs.db' ||
    lower === 'picasa.ini' ||
    name.endsWith('.scc') ||
    name.endsWith('~')
  );
}

async function collectAssetPaths(rootDir, currentDir = rootDir, relPrefix = '', out = []) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldIgnoreAssetEntry(entry.name)) continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectAssetPaths(rootDir, fullPath, relPath, out);
    } else if (entry.isFile()) {
      out.push(relPath);
    }
  }
  return out;
}

export async function computeAssetsIntegritySha256(publicDir) {
  const paths = await collectAssetPaths(publicDir);
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const hash = createHash('sha256');
  const pathLenBuf = Buffer.allocUnsafe(4);
  const fileLenBuf = Buffer.allocUnsafe(8);

  for (const relPath of paths) {
    const fileBytes = await readFile(join(publicDir, ...relPath.split('/')));
    const pathBytes = Buffer.from(relPath, 'utf8');
    pathLenBuf.writeUInt32BE(pathBytes.length, 0);
    fileLenBuf.writeBigUInt64BE(BigInt(fileBytes.length), 0);
    hash.update(pathLenBuf);
    hash.update(pathBytes);
    hash.update(fileLenBuf);
    hash.update(fileBytes);
  }

  return hash.digest('hex');
}

export async function applyAndroidCspAndIntegrity({
  publicDir = 'android/app/src/main/assets/public',
  integrityOutPath = 'android/app/assets-integrity.sha256',
} = {}) {
  const assets = 'https://localhost/assets/';
  const policy = [
    "default-src 'none'", `script-src ${assets} 'wasm-unsafe-eval'`, `worker-src ${assets}`,
    "style-src 'self'", "font-src 'self'", `img-src 'self' data: ${SITE_ICON_PROVIDER}`, "manifest-src 'self'",
    "media-src 'self' blob:", "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com https://api.pwnedpasswords.com",
    "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; ');
  for (const name of ['index.html', 'auth.html']) {
    const path = join(publicDir, name);
    const html = await readFile(path, 'utf8');
    if (!html.includes('<head>')) throw new Error(`Missing head in ${name}`);
    if (!html.includes('http-equiv="Content-Security-Policy"')) {
      await writeFile(path, html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="${policy}">`));
    }
  }
  const digest = await computeAssetsIntegritySha256(publicDir);
  await writeFile(integrityOutPath, `${digest}\n`, 'utf8');
  return digest;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain && process.env.CAPACITOR_PLATFORM_NAME === 'android') {
  await applyAndroidCspAndIntegrity();
}
