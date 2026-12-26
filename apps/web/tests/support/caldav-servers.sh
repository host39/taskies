#!/usr/bin/env bash
# Starts Radicale and Xandikos on localhost for the live CalDAV tests (`make test-caldav`), with
# throwaway storage and disposable test users. No Docker. Both servers must be installed:
#   python3 -m venv /tmp/rad && /tmp/rad/bin/pip install radicale xandikos
# Set RAD_BIN to another virtualenv's bin directory. Stops both servers on Ctrl-C, or leaves them
# running with --background (CI), once both answer.
set -euo pipefail

BIN="${RAD_BIN:-/tmp/rad/bin}"
DIR="$(mktemp -d "${TMPDIR:-/tmp}/taskies-caldav.XXXXXX")"
USER_NAME="tester"
PASSWORD="tester-pass"
OTHER_USER="other-tester"
OTHER_PASSWORD="other-tester-pass"
RADICALE_PORT="${RADICALE_PORT:-5232}"
XANDIKOS_PORT="${XANDIKOS_PORT:-5233}"

pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$DIR"
}
trap cleanup EXIT INT TERM

mkdir -p "$DIR/radicale" "$DIR/xandikos"
printf '%s\n' "$USER_NAME:$PASSWORD" "$OTHER_USER:$OTHER_PASSWORD" >"$DIR/htpasswd"

if [[ -x "$BIN/radicale" ]]; then
  "$BIN/radicale" \
    --server-hosts "127.0.0.1:$RADICALE_PORT" \
    --auth-type htpasswd --auth-htpasswd-filename "$DIR/htpasswd" --auth-htpasswd-encryption plain \
    --storage-filesystem-folder "$DIR/radicale" >"$DIR/radicale.log" 2>&1 &
  pids+=($!)
  echo "Radicale:  CALDAV_TEST_URL=http://127.0.0.1:$RADICALE_PORT/$USER_NAME/ CALDAV_TEST_USER=$USER_NAME CALDAV_TEST_PASSWORD=$PASSWORD"
  echo "Second account: CALDAV_TEST_OTHER_URL=http://127.0.0.1:$RADICALE_PORT/$OTHER_USER/ CALDAV_TEST_OTHER_USER=$OTHER_USER CALDAV_TEST_OTHER_PASSWORD=$OTHER_PASSWORD"
else
  echo "Radicale not found in $BIN (set RAD_BIN); skipped" >&2
fi

if [[ -x "$BIN/xandikos" ]]; then
  # Xandikos keeps a git repository per collection; a global git config that signs commits
  # (with a key this script cannot reach) would break it, so it gets an empty one.
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    GIT_AUTHOR_NAME=xandikos GIT_AUTHOR_EMAIL=xandikos@localhost \
    GIT_COMMITTER_NAME=xandikos GIT_COMMITTER_EMAIL=xandikos@localhost \
    "$BIN/xandikos" serve -d "$DIR/xandikos" --defaults -l 127.0.0.1 -p "$XANDIKOS_PORT" \
    --no-detect-systemd >"$DIR/xandikos.log" 2>&1 &
  pids+=($!)
  echo "Xandikos:  CALDAV_TEST_URL=http://127.0.0.1:$XANDIKOS_PORT/ CALDAV_TEST_USER=$USER_NAME CALDAV_TEST_PASSWORD=$PASSWORD  (no auth; any credentials work)"
else
  echo "Xandikos not found in $BIN (set RAD_BIN); skipped" >&2
fi

for port in "$RADICALE_PORT" "$XANDIKOS_PORT"; do
  for _ in $(seq 1 50); do
    if curl -s -o /dev/null "http://127.0.0.1:$port/"; then break; fi
    sleep 0.2
  done
done

if [[ "${1:-}" == "--background" ]]; then
  trap - EXIT INT TERM
  exit 0
fi
echo "Run: make test-caldav with one set of variables. Logs and data: $DIR. Ctrl-C stops the servers."
wait
