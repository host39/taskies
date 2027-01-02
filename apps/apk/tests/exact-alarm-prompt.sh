#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: bash $0 <Taskies debug APK> <matching Android test APK>" >&2
  exit 2
fi

app=app.taskies
tests=app.taskies.test
if [[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') != 1 ||
      $(adb shell getprop ro.build.version.sdk | tr -d '\r') != 35 ]]; then
  echo 'Use a disposable Android 35 emulator.' >&2
  exit 2
fi
for package in "$app" "$tests"; do
  if [[ $(adb shell pm path "$package" | tr -d '\r') == package:* ]]; then
    echo 'Use an emulator without Taskies or its test APK installed.' >&2
    exit 2
  fi
done

installed_app=false
installed_tests=false
# Invoked by the EXIT trap.
# shellcheck disable=SC2317,SC2329
cleanup() {
  if "$installed_tests"; then adb uninstall "$tests" >/dev/null || true; fi
  if "$installed_app"; then adb uninstall "$app" >/dev/null || true; fi
}
trap cleanup EXIT

adb install "$1"
installed_app=true
adb install -t "$2"
installed_tests=true
adb shell pm grant "$app" android.permission.POST_NOTIFICATIONS
adb shell cmd appops set "$app" SCHEDULE_EXACT_ALARM ignore

# The launcher uninstalls after the result. Keep AndroidJUnitRunner from
# finishing the last WebView activity before it can report that result.
instrument_exit=0
result=$(timeout 120 adb shell am instrument -w -r \
  -e waitForActivitiesToComplete false \
  -e class app.taskies.ExactAlarmPromptTest \
  "$tests/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r') || instrument_exit=$?
printf '%s\n' "$result"
if [[ $instrument_exit == 0 ]] &&
  grep -Fxq 'OK (1 test)' <<< "$result" &&
  grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' <<< "$result" &&
  grep -Fxq 'INSTRUMENTATION_CODE: -1' <<< "$result"; then
  exit 0
fi

printf 'Exact-alarm instrumentation did not finish cleanly (shell exit %s).\n' "$instrument_exit" >&2
timeout 8 adb shell dumpsys activity exit-info "$app" | head -n 45 >&2 || true
timeout 8 adb logcat -b crash -d -t 60 | head -c 6000 >&2 || true
if (( instrument_exit != 0 )); then exit "$instrument_exit"; fi
exit 1
