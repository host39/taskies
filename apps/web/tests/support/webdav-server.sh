#!/usr/bin/env bash
set -euo pipefail

# Throwaway local server for tests/sync/webdav.live.test.ts or the supplied command.
port="${WEBDAV_TEST_PORT:-5234}"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
mkdir "$root/files"
cat > "$root/server.yaml" <<CONFIG
host: 127.0.0.1
port: $port
provider_mapping:
  "/": "$root/files"
http_authenticator:
  accept_basic: true
  accept_digest: false
simple_dc:
  user_mapping:
    "*":
      tester:
        password: tester-pass
CONFIG

wsgidav --config="$root/server.yaml" >"$root/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; rm -rf "$root"' EXIT
for ((attempt=0; attempt<50; attempt++)); do
  if curl --silent --fail --user tester:tester-pass --request OPTIONS "http://127.0.0.1:$port/" >/dev/null; then
    export WEBDAV_TEST_URL="http://127.0.0.1:$port/" WEBDAV_TEST_USER=tester WEBDAV_TEST_PASSWORD=tester-pass
    export WEBDAV_TEST_ROOT="$root/files"
    if (( $# )); then
      "$@"
    else
      pnpm --filter @taskies/web exec rstest run tests/sync/webdav.live.test.ts
    fi
    exit
  fi
  sleep .1
done
cat "$root/server.log" >&2
exit 1
