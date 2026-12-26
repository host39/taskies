#!/usr/bin/env bash
# Disposable public password recovery through real Taskies, SMTP and OPAQUE.
# Requires built server + web, PostgreSQL binaries on PATH, mailpit and a Chromium browser.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../../../.."
api="${RECOVERY_TEST_API:-$PWD/target/release/server}"
mailpit="$(command -v "${MAILPIT_BIN:-mailpit}")"
chrome="$(command -v "${CHROME_BIN:-chromium}")"
test -x "$api"
test -f apps/web/dist/index.html
work="$(mktemp -d "${TMPDIR:-/tmp}/taskies-recovery.XXXXXXXX")"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  if [[ -e "$work/db/postmaster.pid" ]]; then
    pg_ctl -D "$work/db" -m immediate -w stop >/dev/null || return 1
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
ready() {
  for _ in {1..100}; do
    kill -0 "$1" 2>/dev/null || break
    if curl -fs --noproxy '*' --max-time 2 "$2" >/dev/null; then return; fi
    sleep .1
  done
  echo "Recovery fixture did not start at $2" >&2
  return 1
}
# All services have private state. No SMTP relay, existing inbox or existing database.
db_password="$(openssl rand -hex 24)"
printf '%s\n' "$db_password" >"$work/pw"
initdb -D "$work/db" -U postgres --encoding=UTF8 --no-locale --auth-local=trust \
  --auth-host=scram-sha-256 --pwfile="$work/pw" >/dev/null
pg_ctl -D "$work/db" -l "$work/db.log" -o "-h 127.0.0.1 -p 5594 -k $work" -w start >/dev/null
env -i PATH="$PATH" HOME="$work" TMPDIR="$work" "$mailpit" --disable-version-check \
  --listen 127.0.0.1:5593 --smtp 127.0.0.1:5592 --quiet >"$work/mail.log" 2>&1 &
pids+=("$!")
ready "$!" http://127.0.0.1:5593/readyz
origin=http://127.0.0.1:5590
setup="$(openssl rand -hex 24)"
env -i PATH="$PATH" HOME="$work" TMPDIR="$work" \
  HOST=127.0.0.1 PORT=5591 LOG_LEVEL=error \
  DB_HOST=127.0.0.1 DB_PORT=5594 DB_NAME=postgres DB_USER=postgres DB_PASSWORD="$db_password" \
  DATABASE_URL="postgres://postgres:$db_password@127.0.0.1:5594/postgres" \
  AUTH_PUBLIC_URL="$origin" AUTH_SETUP_TOKEN="$setup" AUTH_METHODS=password,email AUTH_EMAIL_TTL_MINUTES=1 \
  AUTH_MFA=true AUTH_MFA_KEY="$(openssl rand -base64 32 | tr "+/" "-_")" \
  AUTH_SMTP_URL=smtp://127.0.0.1:5592 AUTH_EMAIL_LINK_URL="$origin/auth/email" \
  AUTH_PASSWORD_RECOVERY_URL="$origin/auth/recover" AUTH_SIGNUP_LINK_URL="$origin/auth/signup" \
  CORS_ALLOWED_ORIGINS="$origin" BACKUP_DIR="$work/backups" ATTACHMENTS_DIR="$work/files" \
  bash scripts/with-env.sh apps/api/.env.sample "$api" >"$work/api.log" 2>&1 &
pids+=("$!")
ready "$!" http://127.0.0.1:5591/health/ready
cd apps/web
TASKIES_RECOVERY_SETUP="$setup" CHROME_BIN="$chrome" TMPDIR="$work" \
  node_modules/.bin/rstest run --config tests/support/recovery-rstest.config.ts "$@"
