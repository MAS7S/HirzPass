// Capacitor also runs this hook for cap sync. Scope it to the copied Android assets.
import { readFile, writeFile } from 'node:fs/promises';

if (process.env.CAPACITOR_PLATFORM_NAME === 'android') {
  const assets = 'https://localhost/assets/';
  const policy = [
    "default-src 'none'", `script-src ${assets} 'wasm-unsafe-eval'`, `worker-src ${assets}`,
    "style-src 'self'", "font-src 'self'", "img-src 'self' data:", "manifest-src 'self'",
    "media-src 'self' blob:", "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com",
    "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; ');
  for (const name of ['index.html', 'auth.html']) {
    const path = `android/app/src/main/assets/public/${name}`;
    const html = await readFile(path, 'utf8');
    if (!html.includes('<head>')) throw new Error(`Missing head in ${name}`);
    await writeFile(path, html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="${policy}">`));
  }
}
