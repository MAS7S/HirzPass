// Bundles the checks of the vault storage (tests/vault-store) into one script that a page can run as `storeChecks`.
//
// Usage: node scripts/build-store-checks.mjs OUTPUT_FILE [--stand-in]   With --stand-in, no Android or Windows app is needed.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const [output, standIn] = process.argv.slice(2);
if (!output) throw new Error('Usage: node scripts/build-store-checks.mjs OUTPUT_FILE [--stand-in]');
const folder = fileURLToPath(new URL('../tests/vault-store/', import.meta.url));
await build({
  stdin: { contents: `${standIn ? "import './stand-in.js';\n" : ''}export * from './checks.js';`, resolveDir: folder },
  bundle: true, format: 'iife', globalName: 'storeChecks', target: ['es2022'], outfile: output, logLevel: 'warning',
});
