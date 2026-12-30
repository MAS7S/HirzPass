#!/usr/bin/env bash
# Tests the native vault core of the minified release app on emulators: tests/release-core/ReleaseCoreCheck.java runs on the
# classes and the library of the APK itself, then with no library and with damaged ones. Then the app must start, also
# from an APK without the library.
#
# Usage: check-release-core.sh APK PLATFORM...
# It needs the environment of a signed release build: HIRZ_KEYSTORE_PATH and the other settings in android/app/build.gradle.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
apk="$(realpath -- "$1")"
shift
source scripts/android-emulator.sh
tools="$ANDROID_HOME/build-tools/$(ls "$ANDROID_HOME/build-tools" | sort -V | tail -1)"
android="$ANDROID_HOME/platforms/$(ls "$ANDROID_HOME/platforms" | sort -V | tail -1)/android.jar"
work="$(mktemp -d "$RUNNER_TEMP/hirz-release-core.XXXXXXXX")"
app=app.hirz.vault
folder=/data/local/tmp/hirz-core

# The check is compiled against the classes from before R8 and then runs against what R8 left of them.
classes=android/app/build/tmp/kotlin-classes/release
# The app must use the core when the build says so, and not at all after a way back.
switch="$(sed -n 's/.* NATIVE_CORE = \(true\|false\);.*/\1/p' \
  android/app/build/generated/source/buildConfig/release/app/hirz/vault/BuildConfig.java)"
[ -n "$switch" ] || { echo '::error::NATIVE_CORE of the release build is unknown'; exit 1; }
echo "NATIVE_CORE of this build: $switch"
mkdir "$work/classes" "$work/none" "$work/text" "$work/half"
javac --release 11 -classpath "$classes:$android" -d "$work/classes" tests/release-core/ReleaseCoreCheck.java
"$tools/d8" --min-api 24 --lib "$android" --classpath "$classes" --output "$work/check.jar" "$work"/classes/*.class

echo "The APK has $(stat -c %s "$apk") bytes"
library=lib/x86_64/libhirz_android.so
unzip -p "$apk" "$library" > "$work/library.so"
echo 'not a library' > "$work/text/libhirz_android.so"
head -c "$(( $(stat -c %s "$work/library.so") / 2 ))" "$work/library.so" > "$work/half/libhirz_android.so"

cp "$apk" "$work/without.zip"
zip -q -d "$work/without.zip" 'lib/*/libhirz_android.so'
"$tools/zipalign" -P 16 4 "$work/without.zip" "$work/without.apk"
"$tools/apksigner" sign --ks "$HIRZ_KEYSTORE_PATH" --ks-pass env:HIRZ_ANDROID_STORE_PASSWORD \
  --ks-key-alias "$HIRZ_ANDROID_KEY_ALIAS" --key-pass env:HIRZ_ANDROID_KEY_PASSWORD "$work/without.apk"

fail() {
  echo "::error::$1"
  adb logcat -d -b main,crash | grep -E 'FATAL|AndroidRuntime|Fatal signal|Abort message|backtrace| #[0-9]+ pc' | tail -60 || true
  exit 1
}

# Usage: check LIBRARY_FOLDER works|missing
check() {
  local output status=0
  output="$(adb shell "CLASSPATH=$folder/check.jar:$installed app_process -Djava.library.path=$1 / ReleaseCoreCheck \
    $folder/native-core-web.json $2 $switch" 2>&1)" || status=$?
  echo "$output"
  # A crash while the process ends comes after the word.
  if [ "$status" != 0 ] || ! grep -qE '^PASSED\s*$' <<< "$output"; then
    fail "$platform: the check with the library in $1 failed (status $status)"
  fi
}

starts() {
  local pid crash
  adb logcat -b all -c || true
  adb shell am force-stop "$app"
  adb shell am start -W -n "$app/.MainActivity" | grep -q 'Status: ok' || fail "$platform: the app does not start $1"
  pid="$(adb shell pidof "$app" | tr -d '\r')" || true
  sleep 10
  # Android may start an app again after a crash, and then it has another number.
  if [ -z "$pid" ] || [ "$pid" != "$(adb shell pidof "$app" | tr -d '\r')" ]; then
    fail "$platform: the app closed after its start $1"
  fi
  crash="$(adb logcat -d -b crash)" || fail "$platform: the log of crashes cannot be read"
  if grep -qE "Process: $app|>>> $app" <<< "$crash"; then fail "$platform: the app crashed after its start $1"; fi
  echo "ok: the app starts $1"
}

for platform in "$@"; do
  echo "== $platform"
  start_emulator "$platform"
  adb install "$apk" > /dev/null || fail "$platform: the APK cannot be installed"
  installed="$(adb shell pm path "$app" | tr -d '\r' | sed -n 's/^package://p' | head -1)"
  adb shell mkdir -p "$folder"
  adb push "$work/check.jar" "$work/none" "$work/text" "$work/half" tests/fixtures/native-core-web.json "$folder" > /dev/null
  check "$installed!/lib/x86_64" works
  for broken in none text half; do check "$folder/$broken" missing; done
  starts 'with the library'
  adb install -r "$work/without.apk" > /dev/null || fail "$platform: the APK without the library cannot be installed"
  starts 'without the library'
  stop_emulator
done
