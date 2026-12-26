#!/usr/bin/env bash
# Starts this checkout's API with a disposable database, port, and attachment directory.
# Runs the standard live sync suite unless a test command is supplied as arguments.
# Needs Postgres (the DB_* variables, by default those of `apps/api/.env.sample`) and `psql`.
# The standard suite also needs the WebAssembly packages (`make wasm`).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$root"
env=(bash scripts/with-env.sh apps/api/.env.sample)

export DB_NAME="taskies_sync_test_$$"
export PORT="${TASKIES_TEST_PORT:-3093}"
export AUTH_SETUP_TOKEN="$RANDOM$RANDOM$RANDOM$RANDOM-sync-test-$$"
export AUTH_RATE_LIMIT_PER_MINUTE=1000
url="http://127.0.0.1:$PORT"
export AUTH_PUBLIC_URL="$url"
work="$(mktemp -d)"
export ATTACHMENTS_DIR="$work/attachments" BACKUP_DIR="$work/backups"

# Runs one statement in the maintenance database, on the server the API uses.
sql() {
  # shellcheck disable=SC2016
  "${env[@]}" bash -c 'PGPASSWORD="$DB_PASSWORD" psql -qX -v ON_ERROR_STOP=1 \
    -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d postgres -c "$1"' sql "$1"
}

server=""
cleanup() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  sql "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE)" || true
  rm -rf "$work"
}

if curl --silent --max-time 2 "$url/health" >/dev/null; then
  echo "Port $PORT is in use; set TASKIES_TEST_PORT to a free one." >&2
  exit 1
fi
# CI already built both binaries for this checkout before running the live suites.
bin="${TASKIES_TEST_BIN_DIR:-}"
if [[ -z "$bin" ]]; then
  cargo build --quiet --locked -p taskies-api --bin server
  cargo build --quiet --locked -p taskies-database --bin migrate
  bin="${CARGO_TARGET_DIR:-target}/debug"
fi

trap cleanup EXIT
mkdir "$ATTACHMENTS_DIR"
sql "CREATE DATABASE $DB_NAME"
"${env[@]}" "$bin/migrate" >"$work/migrate.log" 2>&1 || { cat "$work/migrate.log" >&2; exit 1; }
"${env[@]}" "$bin/server" >"$work/server.log" 2>&1 &
server=$!

for ((attempt = 0; attempt < 100; attempt++)); do
  if curl --silent --fail "$url/health" >/dev/null; then
    export TASKIES_TEST_URL="$url" TASKIES_TEST_SETUP_TOKEN="$AUTH_SETUP_TOKEN"
    if (( $# == 0 )); then
      set -- pnpm --filter @taskies/web exec rstest run tests/sync/taskies.live.test.ts
    fi
    "$@"
    exit
  fi
  sleep .1
done
tail -n 20 "$work/server.log" >&2
exit 1
