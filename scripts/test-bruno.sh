#!/usr/bin/env bash
# Runs the Bruno collection against the API. Starts the API with `apps/api/.env.local` when it is
# not already listening, and stops it afterwards. Password sign-in is OPAQUE, which a collection
# cannot run, so rsauth's Rust client registers a fresh account and signs it in first
# (`apps/api/tests/support/opaque-session.rs`). It prepares the encrypted fixtures in the same vault.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://localhost:3000}"
# The setup token of the first account (the local sample's, as in the Bruno environment).
SETUP_TOKEN="${SETUP_TOKEN:-local-setup-token-change-me}"
# The address the API's sign-ins are made for.
PUBLIC_URL="$(bash scripts/with-env.sh apps/api/.env.local printenv AUTH_PUBLIC_URL)"
RUN_DIR="$ROOT/apps/api/tests/bruno/.run"
mkdir -p "$RUN_DIR"
# Bruno reads file bodies relative to the collection before expanding variables.
fixtures="$RUN_DIR/fixtures"
mkdir -m 700 "$fixtures"

api_pid=""
cleanup() {
  for file in "$fixtures/account.env" "$fixtures/attachment.bin"; do
    if [[ -f "$file" ]]; then unlink "$file"; fi
  done
  rmdir "$fixtures"
  if [[ -n "$api_pid" ]]; then
    kill "$api_pid" 2>/dev/null || true
    wait "$api_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if ! curl -sf "$BASE_URL/health" >/dev/null; then
  if [[ -z "${BRUNO_API_EXECUTABLE:-}" ]]; then
    cargo build -q -p taskies-api --bin server
    BRUNO_API_EXECUTABLE="${CARGO_TARGET_DIR:-target}/debug/server"
  fi
  bash scripts/with-env.sh apps/api/.env.local "$BRUNO_API_EXECUTABLE" >"$RUN_DIR/api.log" 2>&1 &
  api_pid=$!

  for _ in $(seq 1 50); do
    curl -sf "$BASE_URL/health" >/dev/null && break
    sleep 0.2
  done

  if ! curl -sf "$BASE_URL/health" >/dev/null; then
    echo "scripts.test-bruno.api-not-ready $BASE_URL" >&2
    tail -n 20 "$RUN_DIR/api.log" >&2 || true
    exit 1
  fi
fi

cargo run -q -p taskies-api --example opaque-session -- \
  "$BASE_URL" "$SETUP_TOKEN" "$PUBLIC_URL" "$fixtures/attachment.bin" >"$fixtures/account.env"
checksum=$(node -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex")' "$fixtures/attachment.bin")

cd apps/api/tests/bruno
"$ROOT/node_modules/.bin/bru" run --env development --env-file "$fixtures/account.env" \
  --env-var "baseUrl=$BASE_URL" --env-var "checksum=$checksum"
