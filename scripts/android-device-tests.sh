#!/usr/bin/env bash
# Starts an emulator on a GitHub runner and runs the connected Android tests on it. Then the browser WASM opens the
# records that Android sealed, and the passkey that it saved. It needs web/wasm/, the synced Android project and the
# libraries in native-core/.
# The WebView of older images cannot run the app, and VaultStoreTest would be skipped.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
source scripts/android-emulator.sh
# With `swiftshader`, emulator 37.3.10 broke off in 3 of 14 runs, each time half a minute into VaultStoreTest.
start_emulator android-35 swangle

output=android/app/build/outputs/connected_android_test_additional_output
rm -rf -- "$output" # Never compare the records of an earlier run.
gradle -p android --no-daemon -Phirz.nativeLibs=native-core :app:connectedDebugAndroidTest 2>&1 |
  tee "$RUNNER_TEMP/hirz-gradle.log" || { report_emulator; exit 1; }

records="$(find "$output" -name native-core-android.json)"
passkey="$(find "$output" -name passkey-android.json)"
test -f "$records"
test -f "$passkey"
HIRZ_NATIVE_RECORDS="$records" HIRZ_NATIVE_PASSKEY="$passkey" node --test tests/native-core.test.mjs
