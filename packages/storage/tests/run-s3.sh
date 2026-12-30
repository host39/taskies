#!/usr/bin/env bash
set -euo pipefail

fixture=$(mktemp -d)
server=
cleanup() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT

release=v1.12.0
asset="versitygw_${release}_Linux_x86_64"
download="https://github.com/versity/versitygw/releases/download/$release/$asset.tar.gz"
checksum=15b44981a0e50e3c96eaa44c416b396a12122fe3f625e71f2db1c26cf36d508e
curl --fail --silent --show-error --location --max-time 120 \
  --proto '=https' --proto-redir '=https' "$download" --output "$fixture/gateway.tar.gz"
printf '%s  %s\n' "$checksum" "$fixture/gateway.tar.gz" | sha256sum --check --status
tar -xf "$fixture/gateway.tar.gz" -C "$fixture" "$asset/versitygw"
mkdir "$fixture/objects"

port=$(python3 - <<'PY'
import socket

with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    print(listener.getsockname()[1])
PY
)
export S3_TEST_ENDPOINT="http://127.0.0.1:$port"
export S3_TEST_BUCKET=taskies-test
export S3_TEST_ACCESS_KEY_ID=taskies-fixture
S3_TEST_SECRET_ACCESS_KEY=$(openssl rand -hex 24)
export S3_TEST_SECRET_ACCESS_KEY
ROOT_ACCESS_KEY_ID="$S3_TEST_ACCESS_KEY_ID" ROOT_SECRET_ACCESS_KEY="$S3_TEST_SECRET_ACCESS_KEY" \
  "$fixture/$asset/versitygw" --port "127.0.0.1:$port" --health /health --quiet \
  posix "$fixture/objects" >"$fixture/gateway.log" 2>&1 &
server=$!

if ! curl --fail --silent --noproxy 127.0.0.1 --max-time 2 --retry 30 --retry-delay 1 \
  --retry-connrefused --retry-max-time 35 "$S3_TEST_ENDPOINT/health" >/dev/null; then
  printf 'The disposable S3 gateway did not become ready.\n' >&2
  exit 1
fi
kill -0 "$server"
printf 'user = "%s:%s"\n' "$S3_TEST_ACCESS_KEY_ID" "$S3_TEST_SECRET_ACCESS_KEY" |
  curl --config - --fail --silent --show-error --noproxy 127.0.0.1 --max-time 10 \
    --aws-sigv4 'aws:amz:us-east-1:s3' --request PUT "$S3_TEST_ENDPOINT/$S3_TEST_BUCKET"

if (( $# == 0 )); then
  set -- cargo test --locked -p taskies-storage --features s3 --test s3_round_trip -- --ignored
fi
"$@"
