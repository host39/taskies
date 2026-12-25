#!/usr/bin/env bash
# Runs the Bruno collection against the API. Starts the API with `apps/api/.env.local` when it is
# not already listening, and stops it afterwards. Password sign-in is OPAQUE, which a collection
# cannot run, so rsauth's Rust client registers a fresh account and signs it in first
# (`apps/api/tests/support/opaque-session.rs`); the collection gets its username and session token.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BASE_URL="${BASE_URL:-http://localhost:3000}"
# The setup token of the first account (the local sample's, as in the Bruno environment).
SETUP_TOKEN="${SETUP_TOKEN:-local-setup-token-change-me}"
# The address the API's sign-ins are made for.
PUBLIC_URL="$(bash scripts/with-env.sh apps/api/.env.local printenv AUTH_PUBLIC_URL)"
RUN_DIR="apps/api/tests/bruno/.run"
mkdir -p "$RUN_DIR"

api_pid=""
cleanup() {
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

read -r username token < <(cargo run -q -p taskies-api --example opaque-session -- "$BASE_URL" "$SETUP_TOKEN" "$PUBLIC_URL")

cd apps/api/tests/bruno
"$ROOT/node_modules/.bin/bru" run --env development --env-var "username=$username" --env-var "token=$token"
