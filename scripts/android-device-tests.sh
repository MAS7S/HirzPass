#!/usr/bin/env bash
# Starts an emulator on a GitHub runner and runs the connected Android tests on it. Then the browser WASM opens the
# records that Android sealed. It needs web/wasm/, the synced Android project and the libraries in native-core/.
# The WebView of older images cannot run the app, and VaultStoreTest would be skipped.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
source scripts/android-emulator.sh
start_emulator android-35

output=android/app/build/outputs/connected_android_test_additional_output
rm -rf -- "$output" # Never compare the records of an earlier run.
gradle -p android --no-daemon -Phirz.nativeLibs=native-core :app:connectedDebugAndroidTest 2>&1 |
  tee "$RUNNER_TEMP/hirz-gradle.log"

records="$(find "$output" -name native-core-android.json)"
test -f "$records"
HIRZ_NATIVE_RECORDS="$records" node --test tests/native-core.test.mjs
