#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: bash $0 <Taskies debug APK> <matching Android test APK>" >&2
  exit 2
fi

app=app.taskies
fixture=app.taskies.test
if [[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') != 1 ||
      $(adb shell getprop ro.build.version.sdk | tr -d '\r') != 35 ]]; then
  echo 'Use a disposable Android 35 emulator for the attachment handoff fixture.' >&2
  exit 2
fi
for package in "$app" "$fixture"; do
  if [[ $(adb shell pm path "$package" | tr -d '\r') == package:* ]]; then
    echo 'The emulator must start without Taskies or its test APK installed.' >&2
    exit 2
  fi
done

read_override() {
  adb shell wm "$1" | tr -d '\r' | sed -n "s/^Override $1: //p"
}

size_override=$(read_override size)
density_override=$(read_override density)
if [[ -n "$size_override" && ! "$size_override" =~ ^[0-9]+x[0-9]+$ ]] ||
   [[ -n "$density_override" && ! "$density_override" =~ ^[0-9]+$ ]]; then
  echo 'Could not save the emulator viewport overrides.' >&2
  exit 1
fi

installed_app=false
installed_fixture=false
# Invoked by the EXIT trap.
# shellcheck disable=SC2317,SC2329
cleanup() {
  if "$installed_fixture"; then adb uninstall "$fixture" >/dev/null || true; fi
  if "$installed_app"; then adb uninstall "$app" >/dev/null || true; fi
  adb shell wm size "${size_override:-reset}" >/dev/null || true
  adb shell wm density "${density_override:-reset}" >/dev/null || true
}
trap cleanup EXIT

# Use the same phone viewport as the installed Task Details suites. The chooser
# uses the system's coordinates, which can differ between preceding suites.
adb shell wm density 320
adb shell wm size 720x1560
size=$(read_override size)
density=$(read_override density)
if [[ "$size" != 720x1560 || "$density" != 320 ]]; then
  echo 'The emulator did not apply the requested handoff viewport.' >&2
  exit 1
fi
printf 'Android PNG chooser viewport: %s at %s dpi\n' "$size" "$density"

adb install "$1"
installed_app=true
adb install -t "$2"
installed_fixture=true

view_args=(
  -a android.intent.action.VIEW -c android.intent.category.DEFAULT \
  -d content://app.taskies.attachments/opened_attachments/fixture.png \
  -t image/png
)
receiver=$(adb shell cmd package query-activities --components "${view_args[@]}" -p "$fixture" | tr -d '\r')
if ! grep -Fxq "$fixture/app.taskies.PngHandoffReceiver" <<< "$receiver"; then
  echo 'Android did not resolve the installed test APK as a PNG receiver.' >&2
  exit 1
fi
# Android may rank the fixture lower than a built-in viewer. Retain only numeric priority
# and default status for the leading registration and the fixture, without logging other apps.
receivers=$(adb shell cmd package query-activities --brief --query-flags 65536 "${view_args[@]}" | tr -d '\r')
receiver_ranks=$(awk -v fixture="$fixture/app.taskies.PngHandoffReceiver" '
  $1 ~ /^priority=-?[0-9]+$/ && $5 ~ /^isDefault=(true|false)$/ {
    rank=$1 " " $5
    if (!first) first=rank
  }
  $1 == fixture && first && rank { print "first " first "; fixture " rank }
' <<< "$receivers")
echo "Android PNG chooser query: ${receiver_ranks:-registered fixture missing from unrestricted default results}"

result=$(timeout 180 adb shell am instrument -w -r \
  -e class app.taskies.AttachmentHandoffTest \
  -e taskiesAttachmentHandoff true \
  "$fixture/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r')
echo "$result"
grep -Fxq 'OK (1 test)' <<< "$result"
grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' <<< "$result"
grep -Fxq 'INSTRUMENTATION_CODE: -1' <<< "$result"

staged_files() {
  adb shell run-as "$app" find cache/opened-attachments -type f | tr -d '\r'
}

staged=$(staged_files)
if [[ "$staged" != cache/opened-attachments/*'/Handoff Fixture.png' || "$staged" == *$'\n'* ]]; then
  echo 'Expected exactly one staged PNG before restarting Taskies.' >&2
  exit 1
fi

# Restart the native app while preserving its data and cache.
adb shell am force-stop "$app"
adb shell am start -W -n "$app/.MainActivity"
for _ in {1..25}; do
  staged=$(staged_files)
  if [[ -z "$staged" ]]; then
    echo 'Taskies removed the staged PNG on startup.'
    exit 0
  fi
  sleep 1
done
echo 'Taskies did not remove the staged PNG after restarting.' >&2
exit 1
