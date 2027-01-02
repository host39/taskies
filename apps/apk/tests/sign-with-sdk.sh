#!/usr/bin/env bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$root"
sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
tools="$(find "$sdk_root/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
mapfile -t packages < <(find apps/apk/gen/android/app/build/outputs/apk -type f -name '*-release-unsigned.apk')
test "${#packages[@]}" -eq 1

work=$(mktemp -d)
trap 'find "$work" -depth -delete' EXIT
export ANDROID_KEY_ALIAS=disposable-test-key
export ANDROID_KEYSTORE_PASSWORD=disposable-test-password
keytool -genkeypair -storetype PKCS12 -keyalg RSA -keysize 2048 -validity 1 \
    -keystore "$work/test-keystore.p12" -alias "$ANDROID_KEY_ALIAS" \
    -storepass:env ANDROID_KEYSTORE_PASSWORD -dname 'CN=Taskies release test'
ANDROID_CERT_SHA256=$(keytool -exportcert -keystore "$work/test-keystore.p12" -alias "$ANDROID_KEY_ALIAS" \
    -storepass:env ANDROID_KEYSTORE_PASSWORD | sha256sum | cut -d' ' -f1)
export ANDROID_CERT_SHA256
ANDROID_KEYSTORE_BASE64=$(base64 -w0 "$work/test-keystore.p12")
export ANDROID_KEYSTORE_BASE64
bash scripts/sign-android-release.sh "$tools" "${packages[0]}" "$work/signed.apk"
"$tools/apksigner" verify "$work/signed.apk"
