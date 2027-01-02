#!/usr/bin/env bash
# Preflight the installed provider stack on one disposable GitHub-hosted AVD.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || $# -lt 2 || $# -gt 3 ]]; then
  echo "Use the manual Installed DAVx⁵ preflight workflow on a hosted runner." >&2
  exit 2
fi
: "${RUNNER_TEMP:?}"
: "${RAD_BIN:?}"
case "$1" in
  opentasks) provider_package=org.dmfs.tasks; provider_version=82200 ;;
  jtx-board) provider_package=at.techbee.jtx; provider_version=217040013 ;;
  *) exit 2 ;;
esac
provider=$1
taskies_apk=$2
test_apk="${3:-}"
test -s "$taskies_apk"
if [[ -n $test_apk ]]; then test -s "$test_apk"; fi
scripts=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$scripts/../../../.." && pwd)
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
sdk_manager=$(find "$sdk/cmdline-tools" -maxdepth 3 -type f -name sdkmanager | sort -V | tail -1)
test -x "$sdk_manager"
PATH="$(dirname "$sdk_manager"):$sdk/emulator:$sdk/platform-tools:$PATH"
export PATH

out="$RUNNER_TEMP/davx-evidence"
mkdir -p "$out"
artifacts=$(bash "$scripts/prepare.sh" "$RUNNER_TEMP")
scratch=$(mktemp -d "$RUNNER_TEMP/davx-runtime.XXXXXX")
export ANDROID_USER_HOME="$scratch/android"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
fixture_pid=''
emulator_pid=''
reverse_active=false
probe_forward=''
cleanup() {
  local pid
  if [[ -n $probe_forward ]]; then
    "${adb_device[@]}" forward --remove "tcp:$probe_forward" >/dev/null 2>&1 || true
  fi
  if [[ "$reverse_active" == true ]]; then
    "${adb_device[@]}" reverse --remove tcp:5232 >/dev/null 2>&1 || true
  fi
  for pid in "$emulator_pid" "$fixture_pid"; do
    if [[ -n $pid ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT

# Same SDK-managed API 35 image and KVM setup as Native CI.
image='system-images;android-35;google_apis;x86_64'
"$sdk_manager" --sdk_root="$sdk" emulator "$image"
printf 'no\n' | avdmanager create avd --name taskies-davx --package "$image" \
  --path "$ANDROID_AVD_HOME/taskies-davx.avd"
test -s "$ANDROID_AVD_HOME/taskies-davx.ini"
emulator -avd taskies-davx -port 5554 -no-window -no-audio -no-snapshot -no-boot-anim \
  -gpu swiftshader_indirect > "$out/emulator.log" 2>&1 &
emulator_pid=$!
adb_device=(adb -s emulator-5554)
# Expand the adb command in the timed shell.
# shellcheck disable=SC2016
timeout 180 bash -c '
  adb -s emulator-5554 wait-for-device
  until [[ $(adb -s emulator-5554 shell getprop sys.boot_completed | tr -d "\r") == 1 ]]; do sleep 2; done
'
test "$("${adb_device[@]}" shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$("${adb_device[@]}" shell getprop ro.product.cpu.abi | tr -d '\r')" = x86_64
"${adb_device[@]}" shell wm dismiss-keyguard

# Expose the disposable host fixture on the test device’s loopback connection.
TMPDIR="$scratch" bash "$root/apps/web/tests/support/caldav-servers.sh" > "$out/caldav.log" 2>&1 &
fixture_pid=$!
timeout 20 bash -c 'until curl --silent --output /dev/null http://127.0.0.1:5232/; do sleep 0.2; done'
bash "$scripts/seed-radicale.sh" "$provider" > "$out/seed.ics"
grep -q '^SUMMARY:Taskies DAVx Seed Task' "$out/seed.ics"
"${adb_device[@]}" reverse tcp:5232 tcp:5232
reverse_active=true
device_url=http://127.0.0.1:5232/tester/
# Reach the same device port as DAVx⁵: host curl -> ADB forward -> emulator
# loopback :5232 -> ADB reverse -> Radicale. Avoid depending on adb shell stdin EOF.
probe_log="$out/emulator-to-radicale.txt"
probe_error="$scratch/adb-probe.err"
if ! probe_port=$("${adb_device[@]}" forward --no-rebind tcp:0 tcp:5232 2>"$probe_error"); then
  {
    printf '%s\n' 'ADB could not forward an ephemeral host port into the emulator.'
    head -c 512 "$probe_error"
  } | tee "$probe_log" >&2
  exit 1
fi
if [[ ! $probe_port =~ ^[1-9][0-9]{0,4}$ ]] || (( probe_port > 65535 )); then
  printf '%s\n' 'ADB did not report a valid ephemeral host port.' | tee "$probe_log" >&2
  exit 1
fi
probe_forward=$probe_port
probe_body="$scratch/emulator-probe.ics"
: > "$probe_body"
probe_result=0
probe_status=$(curl --silent --show-error --noproxy '*' --connect-timeout 3 --max-time 10 \
  --max-filesize 8192 --user tester:tester-pass --header 'Host: 127.0.0.1:5232' \
  --output "$probe_body" --write-out '%{http_code}' \
  "http://127.0.0.1:$probe_forward/tester/taskies-$provider/seed.ics" 2>"$probe_error") || probe_result=$?
seed_matches=false
if cmp -s "$out/seed.ics" "$probe_body"; then seed_matches=true; fi
printf 'Emulator Radicale probe: curl=%s HTTP=%s bytes=%s seed_matches=%s\n' \
  "$probe_result" "${probe_status:-000}" "$(wc -c < "$probe_body")" "$seed_matches" | tee "$probe_log"
if [[ $probe_result != 0 || $probe_status != 200 || $seed_matches != true ]]; then
  {
    head -c 512 "$probe_error"
    printf '\nADB reverse mapping for the fixture:\n'
    "${adb_device[@]}" reverse --list 2>/dev/null | grep -F 'tcp:5232 tcp:5232' | head -n 3 || true
  } | tee -a "$probe_log" >&2
  exit 1
fi
"${adb_device[@]}" forward --remove "tcp:$probe_forward"
probe_forward=''

"${adb_device[@]}" install "$artifacts/davx5.apk"
"${adb_device[@]}" install "$artifacts/$provider.apk"
"${adb_device[@]}" install "$taskies_apk"
assert_version() {
  local actual
  actual=$("${adb_device[@]}" shell dumpsys package "$1")
  grep -Eq "^[[:space:]]*versionCode=$2( |$)" <<< "$actual"
  printf '%s versionCode=%s\n' "$1" "$2" >> "$out/packages.txt"
}
assert_version at.bitfire.davdroid 405240100
assert_version "$provider_package" "$provider_version"
"${adb_device[@]}" shell pm path app.taskies >> "$out/packages.txt"
"${adb_device[@]}" shell am start -W -n app.taskies/app.taskies.MainActivity > "$out/taskies-launch.txt"
grep -q '^Status: ok' "$out/taskies-launch.txt"
"${adb_device[@]}" shell am start -W -n at.bitfire.davdroid/at.bitfire.davdroid.ui.setup.LoginActivity \
  -d "$device_url" --es username tester --es password tester-pass > "$out/davx-login-launch.txt"
grep -q '^Status: ok' "$out/davx-login-launch.txt"
"${adb_device[@]}" exec-out screencap -p > "$out/davx-login.png"
test -s "$out/davx-login.png"

printf '%s\n' "Installed $provider, DAVx⁵ and Taskies, reached the Radicale fixture from Android, and launched DAVx⁵ login."
if [[ -n $test_apk ]]; then
  python3 "$scripts/roundtrip.py" "$provider" "$out" "$test_apk" "$device_url"
else
  printf '%s\n' 'Provider permissions, account/collection selection, and task round trips still need device confirmation.'
fi
