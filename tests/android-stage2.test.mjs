import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Quick-Fill password copy uses SensitiveClipboard and background clear ignores hasWindowFocus', async () => {
  const authKt = await readFile('android/app/src/main/java/app/hirz/vault/AutofillAuthActivity.kt', 'utf8');
  assert.match(authKt, /if \(choice == 1\)[\s\S]*SensitiveClipboard\.copy\(this, value, 15_000L\)/);

  const deviceJava = await readFile('android/app/src/main/java/app/hirz/vault/HirzDevicePlugin.java', 'utf8');
  const clipJava = await readFile('android/app/src/main/java/app/hirz/vault/SensitiveClipboard.java', 'utf8');
  assert.doesNotMatch(deviceJava, /hasWindowFocus\(/);
  assert.doesNotMatch(clipJava, /hasWindowFocus\(/);
  assert.match(deviceJava, /SensitiveClipboard\.clearOwnedClip\(/);
});

test('Autofill and KeyboardSwitch enforce HTTPS-only URLs, browser signing verification, and no insecure fallback', async () => {
  const autofillKt = await readFile('android/app/src/main/java/app/hirz/vault/HirzAutofillService.kt', 'utf8');
  const keyboardKt = await readFile('android/app/src/main/java/app/hirz/vault/KeyboardSwitch.kt', 'utf8');
  const imeKt = await readFile('android/app/src/main/java/app/hirz/vault/HirzKeyboardService.kt', 'utf8');

  assert.doesNotMatch(autofillKt, /setOf\("https",\s*"http"\)/);
  assert.doesNotMatch(autofillKt, /scheme\.equals\("http",\s*true\)/);
  assert.doesNotMatch(keyboardKt, /listOf\("http",\s*"https"\)/);

  assert.match(autofillKt, /PackageManager\.GET_SIGNING_CERTIFICATES/);
  assert.match(autofillKt, /isVerifiedBrowser\(pkg, signature\)/);
  assert.match(autofillKt, /!node\.isFocused && node\.visibility == android\.view\.View\.VISIBLE/);
  assert.match(autofillKt, /resolveAutofillBrowserHost\(focus\.origin, compatibilityDomain\)/);

  // The one place that reads an address bar, for the keyboard too.
  const browsersKt = await readFile('android/app/src/main/java/app/hirz/vault/Browsers.kt', 'utf8');
  assert.match(browsersKt, /!node\.isFocused && node\.isVisibleToUser/);
  assert.match(keyboardKt, /browsers\.getValue\(pkg\)\.address\(pkg, windows\.typed, windows\.others\)/);
  assert.match(keyboardKt, /isFillBothPostDelayValid\(/);
  assert.match(imeKt, /expectedHost = sessionHost/);
});
