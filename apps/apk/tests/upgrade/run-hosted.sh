#!/usr/bin/env bash
# Run the upgrade check on a new Android emulator in its own hosted job.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || $# != 2 ]]; then
  echo "Use the Native workflow's disposable Android upgrade option on a hosted runner." >&2
  exit 2
fi
: "${RUNNER_TEMP:?}"
test -s "$1"
test -s "$2"
scripts=$(cd "$(dirname "$0")" && pwd)
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
sdk_manager=$(find "$sdk/cmdline-tools" -maxdepth 3 -type f -name sdkmanager | sort -V | tail -1)
test -x "$sdk_manager"
export PATH="$(dirname "$sdk_manager"):$sdk/emulator:$sdk/platform-tools:$PATH"

image='system-images;android-35;google_apis;x86_64'
"$sdk_manager" --sdk_root="$sdk" emulator "$image"
scratch=$(mktemp -d "$RUNNER_TEMP/taskies-upgrade.XXXXXX")
export ANDROID_USER_HOME="$scratch/android"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
printf 'no\n' | avdmanager create avd --name taskies-upgrade --package "$image" \
  --path "$ANDROID_AVD_HOME/taskies-upgrade.avd"
test -s "$ANDROID_AVD_HOME/taskies-upgrade.ini"
emulator -avd taskies-upgrade -port 5554 -no-window -no-audio -no-snapshot -no-boot-anim \
  -gpu swiftshader_indirect > "$scratch/emulator.log" 2>&1 &
emulator_pid=$!
trap 'kill "$emulator_pid" 2>/dev/null || true; wait "$emulator_pid" 2>/dev/null || true' EXIT

export ANDROID_SERIAL=emulator-5554
if ! timeout 180 bash -c '
  adb -s "$ANDROID_SERIAL" wait-for-device
  until [[ $(adb -s "$ANDROID_SERIAL" shell getprop sys.boot_completed | tr -d "\r") == 1 ]]; do sleep 2; done
'; then
  tail -80 "$scratch/emulator.log"
  exit 1
fi
bash "$scripts/verify.sh" "$1" "$2"
