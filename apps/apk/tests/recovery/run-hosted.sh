#!/usr/bin/env bash
# Disposable Android debug APK, PostgreSQL, Taskies API and Mailpit only.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || $# != 2 ]]; then
  echo "Use the Native workflow's installed Android recovery option on a hosted runner." >&2
  exit 2
fi
app_apk=$(realpath "$1")
test_apk=$(realpath "$2")
test -f "$app_apk"
test -f "$test_apk"
cd "$(dirname "${BASH_SOURCE[0]}")/../../../.."
app=app.taskies
tests=app.taskies.test
if [[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') != 1 ||
      $(adb shell getprop ro.build.version.sdk | tr -d '\r') != 35 ]]; then
  echo "Installed recovery needs a disposable Android 35 emulator." >&2
  exit 2
fi
for package in "$app" "$tests"; do
  if [[ $(adb shell pm path "$package" | tr -d '\r') == package:* ]]; then
    echo "Use an emulator without Taskies or its test APK installed." >&2
    exit 2
  fi
done

CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --locked -p taskies-api \
  --bin server --no-default-features --features email,smtp,password
api=$(realpath "${CARGO_TARGET_DIR:-target}/debug/server")
umask 077
work=$(mktemp -d)
server_pid=""
postgres=""
mailpit=""
reverses=()
installed=()
cleanup() {
  for package in "${installed[@]}"; do adb uninstall "$package" >/dev/null 2>&1 || true; done
  for port in "${reverses[@]}"; do adb reverse --remove "tcp:$port" >/dev/null 2>&1 || true; done
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  for container in "$mailpit" "$postgres"; do
    if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null 2>&1 || true; fi
  done
  rm -rf -- "$work"
}
trap cleanup EXIT

# Same pinned test images as desktop recovery, with private volumes for one run.
postgres_image=postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42
mailpit_image=axllent/mailpit:v1.35.1@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721
db_password=$(openssl rand -hex 24)
postgres=$(docker run --detach --rm --log-driver none --publish 127.0.0.1::5432 \
  -e "POSTGRES_PASSWORD=$db_password" "$postgres_image")
for _ in {1..60}; do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null
db=$(docker port "$postgres" 5432/tcp)
mailpit=$(docker run --detach --rm --log-driver none -e MP_DISABLE_VERSION_CHECK=true \
  --publish 127.0.0.1::1025 --publish 127.0.0.1:16585:8025 "$mailpit_image")
smtp=$(docker port "$mailpit" 1025/tcp)
curl -fs --noproxy '*' --retry 20 --retry-all-errors --retry-delay 1 --max-time 3 \
  "http://127.0.0.1:16585/readyz" >/dev/null

port=16584
origin="http://127.0.0.1:$port"
if curl --silent --noproxy '*' --max-time 2 "$origin/health" >/dev/null; then
  echo "The Android recovery loopback API port is occupied." >&2
  exit 1
fi
for port_to_reverse in "$port" 16585; do
  adb reverse --no-rebind "tcp:$port_to_reverse" "tcp:$port_to_reverse"
  reverses+=("$port_to_reverse")
done

setup_token=$(openssl rand -hex 24)
printf '%s\n' "$setup_token" "recover$(openssl rand -hex 6)" \
  "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" \
  "Before the first frost $(openssl rand -hex 8)" >"$work/fixture"
mkdir "$work/attachments"
env -i PATH="$PATH" TMPDIR="$work" HOST=127.0.0.1 PORT="$port" LOG_LEVEL=error \
  DB_HOST=127.0.0.1 DB_PORT="${db##*:}" DB_USER=postgres DB_PASSWORD="$db_password" DB_NAME=postgres \
  DATABASE_URL="postgres://postgres:$db_password@$db/postgres" \
  AUTH_PUBLIC_URL="$origin" AUTH_SETUP_TOKEN="$setup_token" AUTH_METHODS=password,email \
  AUTH_EMAIL_SECRET="$(openssl rand -hex 32)" AUTH_ENCRYPTION_KEY="$(openssl rand -base64 32 | tr '+/' '-_')" \
  AUTH_SMTP_URL="smtp://$smtp" AUTH_EMAIL_LINK_URL="$origin/auth/email" \
  AUTH_PASSWORD_RECOVERY_URL="$origin/auth/recover" AUTH_SIGNUP_LINK_URL="$origin/auth/signup" \
  BACKUP_DIR="$work/backups" ATTACHMENTS_DIR="$work/attachments" \
  bash scripts/with-env.sh apps/api/.env.sample "$api" >"$work/server.log" 2>&1 &
server_pid=$!
curl -fs --noproxy '*' --retry 30 --retry-all-errors --retry-delay 1 --max-time 3 \
  "$origin/health/ready" >/dev/null
kill -0 "$server_pid"

adb shell wm dismiss-keyguard
adb shell wm density 320
adb shell wm size 720x1560
adb install "$app_apk"
installed+=("$app")
adb install -t "$test_apk"
installed+=("$tests")

stage() {
  local method=$1 result="$work/instrumentation.log"
  timeout 10 adb shell -T "run-as $app sh -c 'umask 077; cat > recovery-fixture'" <"$work/fixture"
  if ! timeout 240 adb shell am instrument -w -r -e waitForActivitiesToComplete false \
      -e class "app.taskies.PasswordRecoveryTest#$method" \
      "$tests/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r' >"$result" ||
      ! grep -Fxq 'OK (1 test)' "$result" ||
      ! grep -Fxq 'INSTRUMENTATION_STATUS_CODE: 0' "$result" ||
      ! grep -Fxq 'INSTRUMENTATION_CODE: -1' "$result"; then
    # Form values, raw HTTP responses and mail contents stay private.
    grep -E '^java.lang.AssertionError: (The Android Task Details check timed out|The matching verification or recovery email did not arrive)' \
      "$result" || true
    echo "Installed Android recovery failed at $method." >&2
    exit 1
  fi
}

stage verifyAddressAndPublishTask
published() {
  docker exec "$postgres" psql -XAt -U postgres -d postgres \
    -c "SELECT id FROM records WHERE kind = 'tasks' AND data IS NOT NULL"
}
original_task=""
for _ in {1..30}; do
  original_task=$(published)
  [[ -z "$original_task" ]] || break
  sleep 1
done
if [[ ! "$original_task" =~ ^[[:alnum:]_-]+$ ]]; then
  echo "Expected one live task in disposable PostgreSQL before recovery." >&2
  exit 1
fi

echo "The installed app verified the address and uploaded the original task."
adb shell pm clear "$app" | tr -d '\r' | grep -Fxq Success
stage recoverByCodeAndReadOriginalTask
test "$(published)" = "$original_task"
echo "A fresh Android profile recovered by email code and rejected the previous password."
echo "The replacement password opened the original synced project, task and notes."
