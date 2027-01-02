#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
config="$root/scripts/android-release-config.mjs"
test "$(env -u ANDROID_RELEASE_TAG node "$config")" = '{}'
test "$(ANDROID_RELEASE_TAG=v0.1.0-alpha.2 GITHUB_RUN_NUMBER=42 node "$config")" = \
    '{"version":"0.1.0-alpha.2","bundle":{"android":{"versionCode":42}}}'
if ANDROID_RELEASE_TAG=v0.1.0-alpha.2 GITHUB_RUN_NUMBER=invalid node "$config" 2>/dev/null; then
    printf '%s\n' 'Accepted an invalid Android version code.' >&2
    exit 1
fi
work=$(mktemp -d)
trap 'find "$work" -depth -delete' EXIT
mkdir "$work/tools"

cat > "$work/tools/aapt" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
test "$1 $2" = 'dump badging'
printf "%s\n" "package: name='app.taskies'" "native-code: 'arm64-v8a'"
if [[ $(cat "$3") == debug ]]; then printf '%s\n' application-debuggable; fi
MOCK
cat > "$work/tools/zipalign" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
test "$1 $2 $3 $4" = '-P 16 -f 4'
cp -- "$5" "$6"
MOCK
cat > "$work/tools/apksigner" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
    sign)
        test "${ANDROID_KEYSTORE_BASE64:-}" = ''
        test "$ANDROID_KEYSTORE_PASSWORD" = fixture-password
        test "$(cat "$3")" = fixture-keystore
        test "${14}" = --out
        cp -- "${16}" "${15}"
        ;;
    verify)
        test "$2" = --print-certs
        test -s "$3"
        test "${ANDROID_KEYSTORE_PASSWORD:-}" = ''
        printf '%s certificate SHA-256 digest: %s\n' "${MOCK_SIGNER:-Signer #1}" "$MOCK_CERTIFICATE"
        ;;
    *) exit 1 ;;
esac
MOCK
chmod +x "$work/tools/"*
export TMPDIR="$work"
ANDROID_KEYSTORE_BASE64=$(printf '%s' fixture-keystore | base64 -w0)
export ANDROID_KEYSTORE_BASE64
export ANDROID_KEYSTORE_PASSWORD=fixture-password
export ANDROID_KEY_ALIAS=test-release
MOCK_CERTIFICATE=$(printf 'AB%.0s' {1..32})
ANDROID_CERT_SHA256=$(printf 'AB:%.0s' {1..31}; printf AB)
export MOCK_CERTIFICATE ANDROID_CERT_SHA256
sign=(bash "$root/scripts/sign-android-release.sh" "$work/tools")

printf release > "$work/unsigned.apk"
"${sign[@]}" "$work/unsigned.apk" "$work/signed.apk"
test -s "$work/signed.apk"
MOCK_SIGNER="V3.0 Signer:" "${sign[@]}" "$work/unsigned.apk" "$work/signed-v3.apk"
test -s "$work/signed-v3.apk"

if MOCK_CERTIFICATE=$(printf 'ff%.0s' {1..32}) "${sign[@]}" "$work/unsigned.apk" "$work/wrong-key.apk" 2>/dev/null; then
    printf '%s\n' 'Accepted an APK signed by an unexpected certificate.' >&2
    exit 1
fi
test ! -e "$work/wrong-key.apk"

printf debug > "$work/debug.apk"
if "${sign[@]}" "$work/debug.apk" "$work/signed-debug.apk" 2>/dev/null; then
    printf '%s\n' 'Accepted a debug APK for release signing.' >&2
    exit 1
fi
test ! -e "$work/signed-debug.apk"
