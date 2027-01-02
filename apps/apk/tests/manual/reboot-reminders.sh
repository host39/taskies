#!/usr/bin/env bash
# Own both emulator starts. Pass a disposable, unused API 35 AVD.
set -euo pipefail

if [[ $# != 4 || ! $1 =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ || ! $2 =~ ^emulator-[0-9]{4}$ ]]; then
  echo "Usage: bash $0 avd-name emulator-PORT app.apk app-test.apk" >&2
  exit 2
fi
avd=$1
serial=$2
port=${serial#emulator-}
app=app.taskies
tests=app.taskies.test
adb_device=(adb -s "$serial")
emulator_pid=''
installed_app=false
installed_tests=false
if adb devices | awk -v serial="$serial" '$1 == serial { seen = 1 } END { exit !seen }'; then
  echo "The emulator serial is already in use" >&2
  exit 2
fi

cleanup() {
  if [[ -n $emulator_pid ]]; then
    if "$installed_tests"; then "${adb_device[@]}" uninstall "$tests" >/dev/null 2>&1 || true; fi
    if "$installed_app"; then "${adb_device[@]}" uninstall "$app" >/dev/null 2>&1 || true; fi
    "${adb_device[@]}" emu kill >/dev/null 2>&1 || true
    kill "$emulator_pid" 2>/dev/null || true
    wait "$emulator_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start() {
  emulator -avd "$avd" -port "$port" -no-window -no-audio -no-snapshot -no-boot-anim \
    -gpu swiftshader_indirect >> "${RUNNER_TEMP:-/tmp}/taskies-reboot-reminders-$port.log" 2>&1 &
  emulator_pid=$!
  # Expand the serial argument in the timed shell.
  # shellcheck disable=SC2016
  timeout 180 bash -c '
    adb -s "$1" wait-for-device
    until [[ $(adb -s "$1" shell getprop sys.boot_completed | tr -d "\r") == 1 ]]; do sleep 1; done
  ' _ "$serial"
  [[ $("${adb_device[@]}" shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]]
  [[ $("${adb_device[@]}" shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
  "${adb_device[@]}" shell wm dismiss-keyguard
}

run_test() {
  local result status=0
  result=$(timeout 90 "${adb_device[@]}" shell am instrument -w -r -e rebootReminders true \
    -e class "app.taskies.RebootRemindersTest#$1" "$tests/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r') || status=$?
  printf '%s\n' "$result"
  [[ $status == 0 ]]
  grep -Fxq "INSTRUMENTATION_STATUS: test=$1" <<< "$result"
  grep -Fxq 'OK (1 test)' <<< "$result"
  grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' <<< "$result"
  grep -Fxq 'INSTRUMENTATION_CODE: -1' <<< "$result"
}

start
for package in "$app" "$tests"; do
  if [[ $("${adb_device[@]}" shell pm path "$package" | tr -d '\r') == package:* ]]; then
    echo "Use an AVD without Taskies installed" >&2
    exit 2
  fi
done
"${adb_device[@]}" install "$3"
installed_app=true
"${adb_device[@]}" install -t "$4"
installed_tests=true
"${adb_device[@]}" shell pm grant "$app" android.permission.POST_NOTIFICATIONS
run_test armBeforePowerOff
# Android 15 excludes never-launched packages from the boot broadcast. Make this
# synthetic install eligible without opening the app and writing to its profile.
unstopped=$("${adb_device[@]}" shell cmd package unstop --user 0 "$app" | tr -d '\r')
grep -Fxq "Package $app new stopped state: false" <<< "$unstopped"

read_checkpoint() {
  "${adb_device[@]}" shell run-as "$app" cat files/reminder-reboot-fixture.json
}

# The emulator stop cuts power. Flush the guest's writes while it is still running.
timeout 20 "${adb_device[@]}" shell sync
checkpoint=$(read_checkpoint)
deadline=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["deadline"])' <<< "$checkpoint")
guest_now=$("${adb_device[@]}" shell date +%s | tr -d '\r')
remaining=$(( (deadline + 999) / 1000 - guest_now ))
(( remaining > 5 ))
started=$SECONDS
"${adb_device[@]}" emu kill
# Expand the emulator PID argument in the timed shell.
# shellcheck disable=SC2016
timeout 30 bash -c 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done' _ "$emulator_pid"
wait "$emulator_pid" || true
emulator_pid=''
(( SECONDS - started + 2 < remaining ))
sleep "$(( remaining + 2 - (SECONDS - started) ))"
start
if [[ $(read_checkpoint) != "$checkpoint" ]]; then
  echo 'The rebooted guest did not preserve the fixture checkpoint.' >&2
  exit 1
fi
# Inspect Android's active notifications before second-phase instrumentation can
# force-stop the app and clear them. Ignore queued, snoozed and historical entries.
active_reminders() {
  timeout 5 "${adb_device[@]}" shell dumpsys notification | tr -d '\r' | awk '
    /^  Notification List:$/ { active = 1; next }
    /^  [^ ]/ { active = 0 }
    active && /^    NotificationRecord\(/ {
      snooze = 0
      if ($0 ~ / pkg=app[.]taskies / && $0 ~ / id=900001 /) due = 1
      if ($0 ~ / pkg=app[.]taskies / && $0 ~ / id=900002 /) snooze = seen_snooze = 1
    }
    active && snooze && /^      flags=/ {
      gsub(/[^[:alnum:]_]+/, " ")
      if ($0 ~ /(^| )INSISTENT( |$)/) insistent = 1
    }
    END { printf "due=%d snooze=%d insistent=%d\n", due, seen_snooze, insistent }
  '
}
observation='unavailable'
observed_until=$(( SECONDS + 30 ))
until (( SECONDS >= observed_until )); do
  observation=$(active_reminders) || observation='unavailable'
  [[ $observation == 'due=1 snooze=1 insistent=1' ]] && break
  sleep 1
done
if [[ $observation != 'due=1 snooze=1 insistent=1' ]]; then
  echo "Expected both active Taskies boot notifications and an insistent snooze. Observed: $observation" >&2
  exit 1
fi
printf 'Observed active Taskies reboot notifications: %s\n' "$observation"
run_test verifyRestoredStateAndReplay
