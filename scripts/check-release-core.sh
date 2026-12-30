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
  adb logcat -d -b main,crash | grep -E 'FATAL|AndroidRuntime|Fatal signal|DEBUG  *:|Watchdog|lowmemorykiller' | tail -60 || true
  exit 1
}

# Only a system that breaks off is asked again. An APK that Android refuses fails at once.
install() {
  local output i
  for i in 1 2 3; do
    if output="$(adb install -r "$1" 2>&1)"; then return; fi
    echo "$output"
    grep -qE 'Broken pipe|find service|device offline|DeadObject' <<< "$output" || break
    settle
  done
  fail "$platform: $(basename -- "$1") cannot be installed"
}

# Usage: check LIBRARY_FOLDER works|missing
check() {
  local output
  output="$(adb shell "CLASSPATH=$folder/check.jar:$installed app_process -Djava.library.path=$1 / ReleaseCoreCheck \
    $folder/native-core-web.json $2" 2>&1)" || true
  echo "$output"
  grep -q '^PASSED' <<< "$output" || fail "$platform: the check with the library in $1 failed"
}

starts() {
  local pid
  adb logcat -c || true
  adb shell am force-stop "$app"
  adb shell am start -W -n "$app/.MainActivity" | grep -q 'Status: ok' || fail "$platform: the app does not start $1"
  sleep 10
  pid="$(adb shell pidof "$app" | tr -d '\r')" || true
  [ -n "$pid" ] || fail "$platform: the app closed after its start $1"
  echo "ok: the app starts $1"
}

for platform in "$@"; do
  echo "== $platform"
  start_emulator "$platform"
  install "$apk"
  installed="$(adb shell pm path "$app" | tr -d '\r' | sed -n 's/^package://p' | head -1)"
  adb shell mkdir -p "$folder"
  adb push "$work/check.jar" "$work/none" "$work/text" "$work/half" tests/fixtures/native-core-web.json "$folder" > /dev/null
  check "$installed!/lib/x86_64" works
  for broken in none text half; do check "$folder/$broken" missing; done
  starts 'with the library'
  install "$work/without.apk"
  starts 'without the library'
  stop_emulator
done
