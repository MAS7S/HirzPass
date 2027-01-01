# Emulators on a GitHub runner, for the scripts that source this file with `set -euo pipefail`.
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
export ANDROID_USER_HOME="$RUNNER_TEMP/hirz-android-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
emulator_pid=
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT

# Usage: start_emulator PLATFORM [GPU], for example android-35. The modes are in `emulator -help-gpu`.
start_emulator() {
  local image="system-images;$1;google_apis;x86_64" i
  mkdir -p "$ANDROID_AVD_HOME"
  for ((i=1; ; i++)); do # A download can arrive damaged.
    if sdkmanager emulator platform-tools "$image" > /dev/null; then break; fi
    if (( i == 3 )); then echo '::error::The emulator could not be downloaded'; exit 1; fi
    sleep 10
  done
  sed -n 's/^Pkg.Revision *= */Android emulator /p' "$ANDROID_HOME/emulator/source.properties"
  echo no | avdmanager create avd --force --name hirz-test --package "$image"
  sudo chmod a+rw /dev/kvm
  "$ANDROID_HOME/emulator/emulator" -avd hirz-test -no-window -no-audio -no-boot-anim \
    -no-snapshot -gpu "${2:-swiftshader}" -partition-size 2047 > "$RUNNER_TEMP/hirz-emulator.log" 2>&1 &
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

# After a failure: says so when the emulator itself is gone, and shows the end of its log.
report_emulator() {
  local status=0
  if kill -0 "$emulator_pid" 2>/dev/null; then echo 'The emulator is still running.'; return; fi
  wait "$emulator_pid" || status=$?
  echo "::error::The emulator itself ended (status $status), so this is no failure of a test. The end of its log follows."
  sudo dmesg 2>/dev/null | grep -iE 'segfault|general protection|out of memory|oom-kill' | tail -5 || true
  tail -40 "$RUNNER_TEMP/hirz-emulator.log" | cut -c1-300 || true
}

stop_emulator() {
  kill "$emulator_pid"
  wait "$emulator_pid" || true
  emulator_pid=
  adb kill-server
}
