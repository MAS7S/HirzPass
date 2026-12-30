# Emulators on a GitHub runner, for the scripts that source this file with `set -euo pipefail`.
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
export ANDROID_USER_HOME="$RUNNER_TEMP/hirz-android-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
emulator_pid=
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT

# Usage: start_emulator PLATFORM, for example android-35
start_emulator() {
  local image="system-images;$1;google_apis;x86_64" api="${1#android-}" options=(-partition-size 2047) i
  mkdir -p "$ANDROID_AVD_HOME"
  sdkmanager emulator platform-tools "$image" > /dev/null
  echo no | avdmanager create avd --force --name hirz-test --package "$image"
  if (( ${api%%.*} >= 36 )); then
    # These need more than the small default device. Without a graphics card the emulator also leaves out GLDirectMem, and
    # then the surfaceflinger of Android 17 stops every few seconds: "Assertion failed: ...hasReadColorBufferDma".
    echo 'disk.dataPartition.size=6G' >> "$ANDROID_AVD_HOME/hirz-test.avd/config.ini"
    options=(-memory 4096 -feature GLDirectMem)
  fi
  sudo chmod a+rw /dev/kvm
  "$ANDROID_HOME/emulator/emulator" -avd hirz-test -no-window -no-audio -no-boot-anim \
    -no-snapshot -gpu swiftshader "${options[@]}" > "$RUNNER_TEMP/hirz-emulator.log" 2>&1 &
  emulator_pid=$!
  for ((i=0; i<150; i++)); do
    if adb shell getprop sys.boot_completed 2>/dev/null | grep -q 1; then return; fi
    if ! kill -0 "$emulator_pid" 2>/dev/null; then break; fi
    sleep 2
  done
  { adb devices; df -h "$RUNNER_TEMP"; free -m; adb shell getprop | grep -E 'boot|init.svc.(zygote|system)'
    adb logcat -d '*:E' | tail -40; } 2>&1 | cut -c1-300 || true
  tail -12 "$RUNNER_TEMP/hirz-emulator.log" | while IFS= read -r line; do echo "::error::${line//%/%25}"; done
  exit 1
}

stop_emulator() {
  kill "$emulator_pid"
  wait "$emulator_pid" || true
  adb kill-server
}
