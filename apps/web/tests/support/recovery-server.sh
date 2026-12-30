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
server=
mail=
stop_api() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
    server=
  fi
}
cleanup() {
  stop_api
  if [[ -n "$mail" ]]; then
    kill "$mail" 2>/dev/null || true
    wait "$mail" 2>/dev/null || true
  fi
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
mail=$!
ready "$mail" http://127.0.0.1:5593/readyz
origin=http://127.0.0.1:5590
setup="$(openssl rand -hex 24)"
base=http://127.0.0.1:5591
start_api() {
  local methods=$1
  shift
  env -i PATH="$PATH" HOME="$work" TMPDIR="$work" \
    HOST=127.0.0.1 PORT=5591 LOG_LEVEL=error \
    DB_HOST=127.0.0.1 DB_PORT=5594 DB_NAME=postgres DB_USER=postgres DB_PASSWORD="$db_password" \
    DATABASE_URL="postgres://postgres:$db_password@127.0.0.1:5594/postgres" \
    AUTH_PUBLIC_URL="$origin" AUTH_SETUP_TOKEN="$setup" AUTH_METHODS="$methods" \
    CORS_ALLOWED_ORIGINS="$origin" BACKUP_DIR="$work/backups" ATTACHMENTS_DIR="$work/files" \
    bash scripts/with-env.sh apps/api/.env.sample env "$@" "$api" >"$work/api.log" 2>&1 &
  server=$!
  ready "$server" "$base/health/ready"
}

# Match RustInit's check_unavailable against Taskies' mounted RSAuth routes.
check_unavailable() {
  local method=$1
  shift
  echo "Checking unavailable password recovery with $method sign-in"
  start_api "$method" -u AUTH_PASSWORD_RECOVERY_URL -u AUTH_SIGNUP_LINK_URL "$@"
  curl -fsS --noproxy '*' --max-time 5 "$base/api/auth/setup" |
    node -e '
      const d = JSON.parse(require("node:fs").readFileSync(0)).data;
      const method = process.argv[1];
      if (d.passwordRecovery !== false || d.methods.length !== 1 || d.methods[0] !== method ||
          d.administratorPasswordEnrollment !== (method === "password")) {
        throw new Error("Unexpected recovery capabilities for " + method);
      }
    ' "$method"
  local status
  status=$(curl -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' \
    -X POST "$base/api/auth/password/forgot")
  if [[ $status != 404 ]]; then
    echo "Expected HTTP 404 for unavailable password recovery, got $status" >&2
    return 1
  fi
  stop_api
}

# Remove the local sample's settings for methods that are deliberately off.
no_password=(-u AUTH_OPAQUE_KEY -u AUTH_REGISTRATION)
no_mail=(-u AUTH_EMAIL_LINK_URL -u AUTH_EMAIL_SECRET -u AUTH_EMAIL_NEW_ACCOUNTS
  -u AUTH_SMTP_URL -u AUTH_SMTP_FROM -u AUTH_SMTP_ALLOW_PLAIN -u AUTH_PRODUCT_NAME)
check_unavailable password "${no_mail[@]}"
check_unavailable email "${no_password[@]}" \
  AUTH_SMTP_URL=smtp://127.0.0.1:5592 AUTH_EMAIL_LINK_URL="$origin/auth/email"
check_unavailable oidc "${no_password[@]}" "${no_mail[@]}" \
  AUTH_OIDC_ISSUER=https://identity.example.test AUTH_OIDC_CLIENT_ID=conformance-client

# All scenarios share one loopback client. Leave enough headroom for setup and
# enrollment calls while keeping a separate email-start limit for the retry test.
start_api password,email AUTH_EMAIL_TTL_MINUTES=1 AUTH_EMAIL_CAPTCHA=true \
  AUTH_RATE_LIMIT_PER_MINUTE=180 AUTH_EMAIL_IP_PER_HOUR=30 \
  AUTH_MFA=true AUTH_MFA_KEY="$(openssl rand -base64 32 | tr "+/" "-_")" \
  AUTH_SMTP_URL=smtp://127.0.0.1:5592 AUTH_EMAIL_LINK_URL="$origin/auth/email" \
  AUTH_PASSWORD_RECOVERY_URL="$origin/auth/recover" AUTH_SIGNUP_LINK_URL="$origin/auth/signup"
cd apps/web
TASKIES_RECOVERY_SETUP="$setup" CHROME_BIN="$chrome" TMPDIR="$work" \
  node_modules/.bin/rstest run --config tests/support/recovery-rstest.config.ts "$@"
