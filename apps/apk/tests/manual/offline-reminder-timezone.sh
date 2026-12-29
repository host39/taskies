#!/usr/bin/env bash
set -euo pipefail

mode=${2-clock}
if [[ $# -lt 1 || $# -gt 2 || ! $1 =~ ^emulator-[0-9]+$ || ! $mode =~ ^(clock|foreground|periodic|quiet|summary|interval|snooze|grouping|stale)$ ]]; then
  echo "Usage: bash $0 emulator-PORT [clock|foreground|periodic|quiet|summary|interval|snooze|grouping|stale] (disposable API 35 AVD)" >&2
  exit 2
fi

device() {
  adb -s "$serial" shell "$@" | tr -d '\r'
}

serial=$1
if [[ $(device getprop ro.kernel.qemu) != 1 || $(device getprop ro.build.version.sdk) != 35 ]]; then
  echo "This test requires a disposable Android 15 emulator" >&2
  exit 2
fi

runner=app.taskies.test/androidx.test.runner.AndroidJUnitRunner
method=localReminderRebasesWithoutReplacingSnooze
argument=offlineReminderTimezone
if [[ $mode == foreground ]]; then
  method=foregroundTakesOverPendingReminderPage
  argument=foregroundReminder
elif [[ $mode == periodic ]]; then
  method=periodicRefreshSchedulesLocalRemindersOffline
  argument=periodicReminder
elif [[ $mode == quiet ]]; then
  method=quietHoursHoldAndDeliverOneOfflineReminder
  argument=quietHoursReminder
elif [[ $mode == summary ]]; then
  method=dailySummaryReadsEditedTaskAndPostsOnceOffline
  argument=dailySummaryReminder
elif [[ $mode == interval ]]; then
  method=compactIntervalRingsTwiceOfflineWithoutConsumingOrdinarySlots
  argument=intervalReminder
elif [[ $mode == snooze ]]; then
  method=snoozeOptionsSurviveRestartOffline
  argument=snoozeOptionsPhase
elif [[ $mode == grouping ]]; then
  method=groupedRemindersKeepIndividualActionsAndDismissal
  argument=groupedReminders
elif [[ $mode == stale ]]; then
  method=schedulerRefreshClosesOnlyAuthoritativelyStaleNotices
  argument=staleReminderNotices
fi
target="app.taskies.OfflineReminderTimezoneTest#$method"
discover=$(timeout 30 adb -s "$serial" shell am instrument -w -r -e log true \
  -e "$argument" true -e class "$target" "$runner")
if [[ $discover != *"INSTRUMENTATION_STATUS: test=$method"* || $discover != *"OK (1 test)"* ]]; then
  echo "The installed instrumentation APK does not contain the offline reminder acceptance case" >&2
  exit 2
fi

clock=$(device date +%s)
started=$SECONDS
automatic_time=$(device settings get global auto_time)
zone=$(device getprop persist.sys.timezone)
automatic_zone=$(device settings get global auto_time_zone)
airplane=$(device settings get global airplane_mode_on)
wifi=$(device settings get global wifi_on)
mobile=$(device settings get global mobile_data)
if [[ ! $clock =~ ^[0-9]{10}$ || ! $automatic_time =~ ^(0|1|null)$ ||
  ! $zone =~ ^[A-Za-z0-9_+/-]+$ || ! $automatic_zone =~ ^(0|1|null)$ ||
  ! $airplane =~ ^[01]$ || ! $wifi =~ ^[01]$ || ! $mobile =~ ^[01]$ ]]; then
  echo "The emulator has unexpected or transitional system settings" >&2
  exit 2
fi

restore_radio() {
  local radio=$1
  local value=$2
  if [[ $value == 1 ]]; then
    device svc "$radio" enable
  else
    device svc "$radio" disable
  fi
}

restore() {
  local status=$?
  local failed=0
  trap - EXIT INT TERM
  if [[ $mode == clock ]]; then
    # Restore the original emulator clock plus elapsed test time, even on a timeout.
    device cmd alarm set-time "$(( (clock + SECONDS - started) * 1000 ))" || failed=1
    if [[ $automatic_time == null ]]; then
      device settings delete global auto_time || failed=1
    else
      device settings put global auto_time "$automatic_time" || failed=1
    fi
    device cmd alarm set-timezone "$zone" || failed=1
    if [[ $automatic_zone == null ]]; then
      device settings delete global auto_time_zone || failed=1
    else
      device settings put global auto_time_zone "$automatic_zone" || failed=1
    fi
  fi
  if [[ $airplane == 1 ]]; then
    device cmd connectivity airplane-mode enable || failed=1
  else
    device cmd connectivity airplane-mode disable || failed=1
  fi
  restore_radio data "$mobile" || failed=1
  restore_radio wifi "$wifi" || failed=1
  if (( failed )); then
    echo "Could not restore every emulator setting" >&2
    if (( status == 0 )); then
      status=1
    fi
  fi
  exit "$status"
}

trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_case() {
  local result status=0
  result=$(timeout 240 adb -s "$serial" shell am instrument -w -r \
    -e "$argument" "$1" -e class "$target" "$runner") || status=$?
  printf '%s\n' "$result"
  if (( status )); then
    exit "$status"
  fi
  if grep -Eq '^INSTRUMENTATION_STATUS_CODE: -(3|4)[[:space:]]*$' <<< "$result"; then
    echo "The offline reminder test did not run" >&2
    exit 1
  fi
  grep -Eq '^OK \(1 test\)[[:space:]]*$' <<< "$result"
}

if [[ $mode == snooze ]]; then
  device input keyevent KEYCODE_WAKEUP
  device wm dismiss-keyguard
  run_case choose
  device am force-stop app.taskies
  run_case restart
else
  run_case true
fi
