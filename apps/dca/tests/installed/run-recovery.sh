#!/usr/bin/env bash
# Run only on a disposable Linux host with the desktop .deb built from this checkout.
set -euo pipefail

CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --locked -p taskies-api \
  --bin server --no-default-features --features email,smtp,password
api=$(realpath "${CARGO_TARGET_DIR:-target}/debug/server")
source apps/dca/tests/installed/install-server.sh

umask 077
source apps/api/tests/support/postgres.sh
work=$(mktemp -d)
server=""
mail=""
cleanup() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  if [[ -n "$mail" ]]; then docker rm -fv "$mail" >/dev/null 2>&1 || true; fi
  docker rm -fv "$database" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# Same image as docker-compose.yml, with a private inbox and no relay.
image=axllent/mailpit:v1.35.1@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721
mail=$(docker run --detach --rm --log-driver none -e MP_DISABLE_VERSION_CHECK=true \
  --publish 127.0.0.1::1025 --publish 127.0.0.1::8025 "$image")
smtp=$(docker port "$mail" 1025/tcp)
inbox=$(docker port "$mail" 8025/tcp)
curl -fsS --noproxy '*' --retry 20 --retry-all-errors --retry-delay 1 --max-time 3 \
  "http://$inbox/readyz" >/dev/null

port=16584
origin="http://127.0.0.1:$port"
if curl --silent --noproxy '*' --max-time 2 "$origin/health" >/dev/null; then
  echo "Loopback port $port is already in use." >&2
  exit 1
fi
openssl rand -hex 24 >"$work/setup"
mkdir "$work/attachments"
env -i PATH="$PATH" HOME="$work" TMPDIR="$work" HOST=127.0.0.1 PORT="$port" LOG_LEVEL=error \
  DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER="$DB_USER" DB_PASSWORD="$DB_PASSWORD" DB_NAME=postgres \
  DATABASE_URL="postgres://$DB_USER:$DB_PASSWORD@$DB_HOST:$DB_PORT/postgres" \
  AUTH_PUBLIC_URL="$origin" AUTH_SETUP_TOKEN="$(<"$work/setup")" AUTH_METHODS=password,email \
  AUTH_EMAIL_SECRET="$(openssl rand -hex 32)" AUTH_ENCRYPTION_KEY="$(openssl rand -base64 32 | tr '+/' '-_')" \
  AUTH_SMTP_URL="smtp://$smtp" AUTH_EMAIL_LINK_URL="$origin/auth/email" \
  AUTH_PASSWORD_RECOVERY_URL="$origin/auth/recover" AUTH_SIGNUP_LINK_URL="$origin/auth/signup" \
  CORS_ALLOWED_ORIGINS=http://127.0.0.1:5487 BACKUP_DIR="$work/backups" ATTACHMENTS_DIR="$work/attachments" \
  bash scripts/with-env.sh apps/api/.env.sample "$api" >"$work/server.log" 2>&1 &
server=$!
curl -fsS --noproxy '*' --retry 30 --retry-all-errors --retry-delay 1 --max-time 3 \
  "$origin/health/ready" >/dev/null
kill -0 "$server"
xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/recovery.py /usr/bin/taskies "$database" "$work/setup" "$port" "${inbox##*:}"
