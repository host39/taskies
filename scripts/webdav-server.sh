#!/usr/bin/env bash
# Starts WsgiDAV on localhost for the live WebDAV tests (`make test-webdav`), with throwaway
# storage and a throwaway user. No Docker. WsgiDAV must be installed:
#   python3 -m venv /tmp/dav && /tmp/dav/bin/pip install wsgidav cheroot
# Set DAV_BIN to another virtualenv's bin directory. Stops the server on Ctrl-C, or runs in the
# background with --background (CI), printing the variables to export.
set -euo pipefail

BIN="${DAV_BIN:-/tmp/dav/bin}"
DIR="$(mktemp -d "${TMPDIR:-/tmp}/taskies-webdav.XXXXXX")"
PORT="${WEBDAV_PORT:-5234}"
USER_NAME="tester"
PASSWORD="tester-pass"

mkdir -p "$DIR/root/$USER_NAME"
cat >"$DIR/wsgidav.yaml" <<YAML
host: 127.0.0.1
port: $PORT
provider_mapping:
  "/": "$DIR/root"
http_authenticator:
  accept_basic: true
  accept_digest: false
  default_to_digest: false
simple_dc:
  user_mapping:
    "*":
      "$USER_NAME":
        password: "$PASSWORD"
lock_storage: true
verbose: 1
YAML

"$BIN/wsgidav" --config "$DIR/wsgidav.yaml" >"$DIR/wsgidav.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then break; fi
  sleep 0.2
done

echo "WEBDAV_TEST_URL=http://127.0.0.1:$PORT/$USER_NAME/taskies-live WEBDAV_TEST_USER=$USER_NAME WEBDAV_TEST_PASSWORD=$PASSWORD"
if [[ "${1:-}" == "--background" ]]; then
  exit 0
fi
trap 'kill "$pid" 2>/dev/null || true; rm -rf "$DIR"' EXIT INT TERM
echo "Run: make test-webdav with these variables. Logs and data: $DIR. Ctrl-C stops the server."
wait "$pid"
