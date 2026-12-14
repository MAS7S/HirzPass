import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('H4: forgetting, deleting, or reconciling deleted vaults clears Android fill snapshot with forget=true', async () => {
  const appJs = await readFile('web/src/app.js', 'utf8');
  const matches = appJs.match(/invalidateFillSnapshot\(\{\s*profile:\s*item\.id,\s*forget:\s*true\s*\}\)/g) ?? [];
  assert.equal(matches.length, 3, 'Expected forget=true in reconcileDeletedVaults, forgetForm, and deleteForm');

  // Rotation invalidation must remain forget-less so pending saves/passkeys survive rotation.
  assert.match(appJs, /invalidateFillSnapshot\(\{\s*profile:\s*previous\.id\s*\}\)/);
});

test('H1 & backup hygiene: AndroidManifest protects backups and gates optional exported components', async () => {
  const manifest = await readFile('android/app/src/main/AndroidManifest.xml', 'utf8');
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(manifest, /android:fullBackupContent="@xml\/backup_rules"/);

  // ShizukuProvider and HirzQuickFillTile start disabled; core autofill/passkeys/IME stay bindable.
  assert.match(manifest, /rikka\.shizuku\.ShizukuProvider"[\s\S]*?android:enabled="false"/);
  assert.match(manifest, /\.HirzQuickFillTile"[\s\S]*?android:enabled="false"/);
  assert.match(manifest, /\.HirzAutofillService"[^>]*android:exported="true"/);
  assert.match(manifest, /\.SiteCredentialService"[\s\S]*?android:exported="true"/);
  assert.match(manifest, /\.HirzKeyboardService"[\s\S]*?android:exported="true"/);

  const extraction = await readFile('android/app/src/main/res/xml/data_extraction_rules.xml', 'utf8');
  const backup = await readFile('android/app/src/main/res/xml/backup_rules.xml', 'utf8');
  for (const xml of [extraction, backup]) {
    for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) {
      assert.match(xml, new RegExp(`<exclude\\s+domain="${domain}"\\s+path="\\."\\s*/>`));
    }
  }
  assert.match(extraction, /<cloud-backup>[\s\S]*<\/cloud-backup>/);
  assert.match(extraction, /<device-transfer>[\s\S]*<\/device-transfer>/);
});

test('Gitignore hygiene: root and Android gitignores cover keystores and credential files', async () => {
  const rootIgnore = await readFile('.gitignore', 'utf8');
  const androidIgnore = await readFile('android/.gitignore', 'utf8');
  for (const pattern of ['*.jks', '*.keystore', '*.p12', '.env', 'keystore.properties']) {
    assert.ok(rootIgnore.includes(pattern), `root .gitignore missing ${pattern}`);
    assert.ok(androidIgnore.includes(pattern), `android/.gitignore missing ${pattern}`);
  }
  assert.ok(!/^\s*#\s*\*\.jks/m.test(androidIgnore));
  assert.ok(!/^\s*#\s*\*\.keystore/m.test(androidIgnore));
  assert.ok(!/^\s*#\s*google-services\.json/m.test(androidIgnore));
});

test('HirzDevicePlugin.autofillPending uses JSONArray matching NativeVault.pending return type', async () => {
  const pluginJava = await readFile('android/app/src/main/java/app/hirz/vault/HirzDevicePlugin.java', 'utf8');
  assert.match(pluginJava, /import org\.json\.JSONArray;/);
  assert.match(pluginJava, /JSONArray changes\s*=\s*\(profile == null \|\| profile\.isEmpty\(\)\)\s*\?\s*new JSONArray\(\)\s*:\s*store\.pending\(profile\);/);
});
