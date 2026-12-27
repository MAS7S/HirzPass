// Fails when code of the local design preview, or its made-up accounts, got into the app.
// Run: node scripts/check-trial-code.mjs [folder of a finished build ...]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Joined from pieces, so that none of them is written in this repository.
const whole = ([first, second]) => first + second;
export const CODE = [['/__pre', 'view/'], ['preview.to', 'do'], ['window.__st', 'eps'], ['design-work', 'shop'], ['hirzpass-work', 'shop'], ['WORKSHOP_', 'SEAT']].map(whole);
export const DATA = [['sara@exam', 'ple.test'], ['noor@exam', 'ple.test'], ['omar@exam', 'ple.test'], ['Test-1234', '5-Test'], ['Test-123', '4-Test']].map(whole);
// Tests may use made-up people of their own. The code of the preview may not be there either.
const TESTS = /(^|\/)(tests|androidTest|test)\/|\.test\.\w+$/;

export function findTraces(files) {
  return files.flatMap(({ name, bytes }) => {
    if (CODE.some(mark => bytes.includes(mark))) return [`${name}: code of the design preview`];
    return !TESTS.test(name) && DATA.some(mark => bytes.includes(mark)) ? [`${name}: made-up test data`] : [];
  });
}

const builtFiles = folder => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
  .map(item => join(item.parentPath, item.name).replaceAll('\\', '/'));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folders = process.argv.slice(2), missing = folders.filter(folder => !existsSync(folder));
  if (missing.length) { console.error(`::error::Not built: ${missing.join(', ')}`); process.exit(1); }
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(name => name && existsSync(name));
  const names = [...tracked, ...folders.flatMap(builtFiles)];
  const found = findTraces(names.map(name => ({ name, bytes: readFileSync(name) })));
  for (const line of found) console.error(`::error::${line}`);
  if (found.length) process.exit(1);
  console.log(`No trial code or test data in ${names.length} files.`);
}
