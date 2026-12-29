#!/usr/bin/env bash
# Starts an emulator on a GitHub runner and runs the connected Android tests on it. Then the browser WASM opens the
# records that Android sealed. It needs web/wasm/, the synced Android project and the libraries in native-core/.
# The WebView of older images cannot run the app, and VaultStoreTest would be skipped.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
export ANDROID_USER_HOME="$RUNNER_TEMP/hirz-android-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
image='system-images;android-35;google_apis;x86_64'
sdkmanager emulator platform-tools "$image"
echo no | avdmanager create avd --name hirz-test --package "$image"
sudo chmod a+rw /dev/kvm
"$ANDROID_HOME/emulator/emulator" -avd hirz-test -no-window -no-audio -no-boot-anim \
  -no-snapshot -gpu swiftshader -partition-size 2047 > "$RUNNER_TEMP/hirz-emulator.log" 2>&1 &
emulator_pid=$!
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT
for ((i=0; i<150; i++)); do
  if adb shell getprop sys.boot_completed 2>/dev/null | grep -q 1; then break; fi
  if ! kill -0 "$emulator_pid" 2>/dev/null || (( i == 149 )); then
    tail -12 "$RUNNER_TEMP/hirz-emulator.log" | while IFS= read -r line; do echo "::error::${line//%/%25}"; done
    exit 1
  fi
  sleep 2
done
output=android/app/build/outputs/connected_android_test_additional_output
rm -rf -- "$output" # Never compare the records of an earlier run.
gradle -p android --no-daemon -Phirz.nativeLibs=native-core :app:connectedDebugAndroidTest 2>&1 |
  tee "$RUNNER_TEMP/hirz-gradle.log"

records="$(find "$output" -name native-core-android.json)"
test -f "$records"
HIRZ_NATIVE_RECORDS="$records" node --test tests/native-core.test.mjs
