#!/usr/bin/env bash
# Verify an in-place Taskies upgrade on a fresh throwaway Android emulator.
set -euo pipefail
umask 077

if (( $# != 2 )); then
  echo "Usage: $0 OLDER_UNSIGNED_APK NEWER_UNSIGNED_APK" >&2
  exit 2
fi
: "${ANDROID_SERIAL:?Set ANDROID_SERIAL to a fresh throwaway emulator}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
tools="$(find "$sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
adb=("$sdk/platform-tools/adb" -s "$ANDROID_SERIAL")
package=app.taskies

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

version_code() {
  local badging code
  badging=$("$tools/aapt" dump badging "$1")
  if [[ $badging == *application-debuggable* || $badging != *"native-code: 'x86_64'"* ]]; then
    fail "Expected a non-debug x86-64 Taskies APK."
  fi
  code=$(sed -En "s/^package: name='app\.taskies' versionCode='([1-9][0-9]{0,9})'.*/\1/p" <<< "$badging")
  [[ $code =~ ^[1-9][0-9]{0,9}$ ]] || fail "Could not read the Taskies APK version code."
  if "$tools/apksigner" verify "$1" >/dev/null 2>&1; then
    fail "Provide unsigned builds so the test can sign both with its disposable key."
  fi
  printf '%s\n' "$code"
}

test -x "$tools/aapt"
test -x "$tools/apksigner"
test -x "$tools/zipalign"
test -x "${adb[0]}"
older=$(version_code "$1")
newer=$(version_code "$2")
(( newer > older )) || fail "The newer APK must have a higher version code."

[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ ]] || fail "The selected serial is not a local Android emulator."
[[ $("${adb[@]}" get-state) == device ]] || fail "The selected emulator is not ready."
property() { "${adb[@]}" shell getprop "$1" | tr -d '\r'; }
[[ $(property ro.kernel.qemu) == 1 && $(property ro.product.cpu.abi) == x86_64 ]] ||
  fail "Select a throwaway x86-64 emulator."
[[ $(property sys.boot_completed) == 1 ]] || fail "Wait for the emulator to finish booting."
packages=$("${adb[@]}" shell pm list packages "$package" | tr -d '\r')
if grep -Fxq "package:$package" <<< "$packages"; then
  fail "Taskies is already installed. Use a fresh throwaway emulator."
fi

work=$(mktemp -d)
trap 'find "$work" -depth -delete' EXIT
export TASKIES_UPGRADE_KEY_PASSWORD=disposable-upgrade-password
keytool -genkeypair -storetype PKCS12 -keyalg RSA -keysize 2048 -validity 1 \
  -keystore "$work/test.p12" -alias taskies-upgrade-test -storepass:env TASKIES_UPGRADE_KEY_PASSWORD \
  -dname 'CN=Taskies disposable Android upgrade test'
expected=$(keytool -exportcert -keystore "$work/test.p12" -alias taskies-upgrade-test \
  -storepass:env TASKIES_UPGRADE_KEY_PASSWORD | sha256sum | cut -d' ' -f1)

sign() {
  local input=$1 output=$2 cert actual
  "$tools/zipalign" -P 16 -f 4 "$input" "$work/aligned.apk"
  "$tools/apksigner" sign --ks "$work/test.p12" --ks-type PKCS12 --ks-key-alias taskies-upgrade-test \
    --ks-pass env:TASKIES_UPGRADE_KEY_PASSWORD --key-pass env:TASKIES_UPGRADE_KEY_PASSWORD \
    --v4-signing-enabled false --out "$output" "$work/aligned.apk"
  cert=$("$tools/apksigner" verify --print-certs "$output")
  actual=$(sed -En 's/^(V[0-9]+([.][0-9]+)? )?Signer( #[0-9]+)?[ :]+certificate SHA-256 digest:[[:space:]]*([[:xdigit:]:]+)[[:space:]]*$/\4/p' <<< "$cert" \
    | tr -d ':' | tr '[:upper:]' '[:lower:]' | sort -u)
  [[ $actual == "$expected" ]] || fail "The APK was not signed by the disposable test key."
}

sign "$1" "$work/older.apk"
sign "$2" "$work/newer.apk"
unset TASKIES_UPGRADE_KEY_PASSWORD

installed() { "${adb[@]}" shell dumpsys package "$package" | tr -d '\r'; }
checked_installation() {
  local snapshot=$1 expected_version=$2 actual_version first_install
  actual_version=$(sed -En 's/^[[:space:]]*versionCode=([0-9]+)([[:space:]].*)?$/\1/p' <<< "$snapshot")
  [[ $actual_version == "$expected_version" ]] || fail "Android reported an unexpected installed version."
  first_install=$(sed -En 's/^[[:space:]]*firstInstallTime=(.+)$/\1/p' <<< "$snapshot")
  [[ -n $first_install ]] || fail "Android did not report the first installation time."
  printf '%s\n' "$first_install"
}

"${adb[@]}" install "$work/older.apk"
before=$(checked_installation "$(installed)" "$older")
"${adb[@]}" install -r "$work/newer.apk"
after=$(checked_installation "$(installed)" "$newer")
[[ $before == "$after" ]] || fail "The first installation time changed during the upgrade."
printf 'Android upgraded Taskies from version code %s to %s in place.\n' "$older" "$newer"
