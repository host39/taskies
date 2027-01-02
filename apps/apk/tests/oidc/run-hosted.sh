#!/usr/bin/env bash
# Run only on a fresh hosted machine with the debug app and its instrumentation APK.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || $# != 1 ]]; then
  echo "Use the Native workflow's installed Android OIDC option on a hosted runner." >&2
  exit 2
fi
mapfile -t apps < <(find "$1" -name '*.apk' ! -path '*/androidTest/*')
mapfile -t tests < <(find "$1" -name '*.apk' -path '*/androidTest/*')
test "${#apps[@]}" -eq 1
test "${#tests[@]}" -eq 1
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
manager=$(find "$sdk/cmdline-tools" -maxdepth 3 -type f -name sdkmanager | sort -V | tail -1)
test -x "$manager"
PATH="$(dirname "$manager"):$sdk/emulator:$sdk/platform-tools:$PATH"
export PATH
android_image='system-images;android-35;google_apis;x86_64'
"$manager" --sdk_root="$sdk" emulator "$android_image"
source apps/api/tests/oidc/servers.sh android

export ANDROID_USER_HOME="$work/android" ANDROID_AVD_HOME="$work/android/avd"
export ANDROID_SERIAL=emulator-5554
mkdir -p "$ANDROID_AVD_HOME"
printf 'no\n' | avdmanager create avd --name taskies-oidc --package "$android_image" \
  --path "$ANDROID_AVD_HOME/taskies-oidc.avd"
test -s "$ANDROID_AVD_HOME/taskies-oidc.ini"
emulator -avd taskies-oidc -port 5554 -no-window -no-audio -no-snapshot -no-boot-anim \
  -gpu swiftshader_indirect >"$work/emulator.log" 2>&1 &
emulator_pid=$!
trap 'kill "$emulator_pid" 2>/dev/null || true; wait "$emulator_pid" 2>/dev/null || true; cleanup' EXIT

wait_for_boot() {
  # Expand the adb command in the timed shell.
  # shellcheck disable=SC2016
  timeout 180 bash -c '
    adb wait-for-device
    until [[ $(adb shell getprop sys.boot_completed | tr -d "\r") == 1 ]]; do sleep 2; done
  '
}
wait_for_boot
kill -0 "$emulator_pid"
test "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" = 35
authelia=false
if [[ -n ${AUTHELIA_TEST_DIR:-} ]]; then
  # Only the fresh Google APIs AVD created above. Add a user CA without changing the
  # system partition or Chrome flags. Reboot to load the user store, then run unprivileged.
  test "${RUNNER_ENVIRONMENT:-}" = github-hosted
  test "$(adb emu avd name | tr -d '\r' | sed -n '1p')" = taskies-oidc
  authelia=true
  hash=$(openssl x509 -in "$work/ca.pem" -subject_hash_old -noout)
  [[ "$hash" =~ ^[0-9a-f]{8}$ ]]
  store=/data/misc/user/0/cacerts-added
  adb root
  adb wait-for-device
  adb shell "mkdir -p $store && test ! -e $store/$hash.0"
  adb push "$work/ca.pem" "$store/$hash.0"
  adb shell "chown system:system $store $store/$hash.0 && chmod 755 $store && chmod 644 $store/$hash.0 && restorecon -R $store"
  adb unroot
  adb wait-for-device
  adb reboot
  wait_for_boot
  test "$(adb shell id -u | tr -d '\r')" = 2000
fi
adb shell wm dismiss-keyguard
# Exercise the supported phone navigation in the installed app.
adb shell wm density 320
adb shell wm size 720x1560
adb install "${apps[0]}"
adb install -t "${tests[0]}"
for port in 16580 16581 16582 16583; do
  adb reverse --no-rebind "tcp:$port" "tcp:$port"
done

resolve() {
  adb shell cmd package resolve-activity --brief -a android.intent.action.VIEW \
    -c android.intent.category.BROWSABLE -d "$1" | tr -d '\r' | tail -1
}
# The installed browser must deliver the actual provider answer to the sole link handler.
callback_handlers=$(adb shell cmd package query-activities --components -a android.intent.action.VIEW \
  -c android.intent.category.BROWSABLE -d app.taskies:/oidc | tr -d '\r')
if [[ "$callback_handlers" != app.taskies/.MainActivity &&
      "$callback_handlers" != app.taskies/app.taskies.MainActivity ]]; then
  echo "Expected MainActivity to be the only Taskies sign-in link handler." >&2
  printf '%s\n' "$callback_handlers" >&2
  exit 1
fi
if [[ "$authelia" == true ]]; then
  handler=$(resolve https://127.0.0.1:16581/)
else
  handler=$(resolve http://127.0.0.1:16581/)
fi
browser=${handler%%/*}
if [[ "$handler" != */* || ! "$browser" =~ ^[a-zA-Z0-9_.]+$ || "$browser" == android ]]; then
  echo "The emulator needs a default browser that can open app links." >&2
  exit 1
fi
echo "Android browser: $browser"
if [[ "$authelia" == true ]]; then
  test "$browser" = com.android.chrome
  adb forward tcp:0 localabstract:chrome_devtools_remote >"$work/chrome-port"
  node apps/api/tests/authelia/installed.mjs "$work" "$work/chrome-port" &
  pids+=("$!")
fi
for name in one two; do
  timeout 10 adb shell -T "run-as app.taskies sh -c 'head -c 48 >oidc-$name'" <"$work/$name/setup"
done

result="$work/instrumentation.log"
if ! timeout 360 adb shell am instrument -w -r -e waitForActivitiesToComplete false \
  -e taskiesOidcAuthelia "$authelia" -e class app.taskies.OidcTest -e taskiesOidcBrowser "$browser" \
  app.taskies.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' >"$result"; then
  echo "Android instrumentation failed or timed out." >&2
  exit 1
fi
if ! grep -Fxq 'OK (1 test)' "$result" || ! grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' "$result" ||
    ! grep -Fxq 'INSTRUMENTATION_CODE: -1' "$result"; then
  grep -E '^java.lang.AssertionError: (The Android Task Details check timed out|OIDC browser)' "$result" || true
  echo "The installed OIDC sign-in did not finish." >&2
  exit 1
fi

projects() {
  docker exec "$database" psql -XAt -U postgres -d "taskies_$1" \
    -c "SELECT id FROM records WHERE kind = 'projects' AND data IS NOT NULL"
}
one=$(adb exec-out run-as app.taskies cat files/project-one)
two=$(adb exec-out run-as app.taskies cat files/project-two)
test -n "$one"
test -n "$two"
projects one >"$work/one/ids"
projects two >"$work/two/ids"
grep -Fxq -- "$one" "$work/one/ids"
grep -Fxq -- "$two" "$work/two/ids"
if grep -Fxq -- "$one" "$work/two/ids" || grep -Fxq -- "$two" "$work/one/ids"; then
  echo "A project reached the wrong Taskies server." >&2
  exit 1
fi
echo "Android signed in twice to the first server and once to the second. Both synced to their own databases."
