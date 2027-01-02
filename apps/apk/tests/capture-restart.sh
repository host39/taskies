#!/usr/bin/env bash
set -euo pipefail

app=app.taskies
tests=app.taskies.test
if [[ $# != 2 || $(adb shell getprop ro.kernel.qemu | tr -d '\r') != 1 ]]; then
  echo 'Pass the debug APK and test APK on a disposable Android emulator.' >&2
  exit 2
fi
for package in "$app" "$tests"; do
  if [[ $(adb shell pm path "$package" | tr -d '\r') == package:* ]]; then
    echo 'Use an emulator without Taskies or its test APK installed.' >&2
    exit 2
  fi
done

adb install "$1"
trap 'adb uninstall "$tests" >/dev/null 2>&1 || true; adb uninstall "$app" >/dev/null 2>&1 || true' EXIT
adb install -t "$2"

test_capture() {
  local result
  result=$(timeout 120 adb shell am instrument -w -r     -e waitForActivitiesToComplete false     -e class "app.taskies.CaptureRestartTest#$1"     "$tests/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r') || {
    printf '%s\n' "$result" >&2
    return 1
  }
  printf '%s\n' "$result"
  grep -Fxq 'OK (1 test)' <<< "$result" &&
    grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' <<< "$result" &&
    grep -Fxq 'INSTRUMENTATION_CODE: -1' <<< "$result"
}

test_capture captureTask
adb shell am force-stop "$app"
test_capture restoreCapture
