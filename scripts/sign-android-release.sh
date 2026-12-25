#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 3 )); then
    printf '%s\n' 'Pass the Android build-tools directory, the unsigned APK, and a new signed APK path.' >&2
    exit 2
fi
tools=$1
input=$2
output=$3
test -s "$input"
test ! -e "$output"

: "${ANDROID_KEYSTORE_BASE64:?Set the Android release keystore secret}"
: "${ANDROID_KEYSTORE_PASSWORD:?Set the Android release keystore password}"
: "${ANDROID_KEY_ALIAS:?Set the Android release key alias}"
: "${ANDROID_CERT_SHA256:?Set the approved Android release certificate fingerprint}"

expected=$(printf '%s' "$ANDROID_CERT_SHA256" | tr -d ':' | tr '[:upper:]' '[:lower:]')
if [[ ! $expected =~ ^[0-9a-f]{64}$ ]]; then
    printf '%s\n' 'The approved certificate fingerprint must contain 64 hexadecimal digits.' >&2
    exit 2
fi
work=$(mktemp -d)
trap 'for file in "$work/key.p12" "$work/aligned.apk" "$work/signed.apk"; do if [[ -e "$file" ]]; then rm -- "$file"; fi; done; rmdir -- "$work"' EXIT

badging=$("$tools/aapt" dump badging "$input")
if [[ $badging != *"package: name='app.taskies'"* || $badging == *application-debuggable* || $badging != *"native-code: 'arm64-v8a'"* ]]; then
    printf '%s\n' 'Expected a non-debug ARM64 Taskies APK.' >&2
    exit 1
fi

printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > "$work/key.p12"
unset ANDROID_KEYSTORE_BASE64
"$tools/zipalign" -P 16 -f 4 "$input" "$work/aligned.apk"
"$tools/apksigner" sign --ks "$work/key.p12" --ks-type PKCS12 --ks-key-alias "$ANDROID_KEY_ALIAS" \
    --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEYSTORE_PASSWORD \
    --v4-signing-enabled false --out "$work/signed.apk" "$work/aligned.apk"
unset ANDROID_KEYSTORE_PASSWORD

cert=$("$tools/apksigner" verify --print-certs "$work/signed.apk")
# New Android build-tools label the certificate by signature scheme. Older releases
# label it by signer number. Every reported signer must have the approved certificate.
actual=$(printf '%s\n' "$cert" \
    | sed -En 's/^(V[0-9]+([.][0-9]+)? )?Signer( #[0-9]+)?[ :]+certificate SHA-256 digest:[[:space:]]*([[:xdigit:]:]+)[[:space:]]*$/\4/p' \
    | tr -d ':' | tr '[:upper:]' '[:lower:]' | sort -u)
if [[ $actual != "$expected" ]]; then
    printf '%s\n' 'The APK signature does not match the approved release certificate.' >&2
    printf '%s\n' "$cert" >&2
    exit 1
fi
mv -- "$work/signed.apk" "$output"
