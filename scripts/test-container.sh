#!/usr/bin/env bash
# Smoke test one local image (or an already pulled release digest) in an isolated network.
set -euo pipefail
image="${1:?usage: scripts/test-container.sh <image>}"
postgres=postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42
stage="Build the Taskies sign-in smoke client"
network=""
database=""
server=""
cleanup() {
  local status=$?
  if (( status != 0 )); then
    echo "Container smoke test failed: $stage" >&2
    if [[ -n "$server" ]]; then
      docker inspect -f 'Taskies status={{.State.Status}} exit={{.State.ExitCode}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$server" >&2 || true
      # Only report startup errors from this disposable server, never the container's environment.
      docker logs "$server" 2>&1 | grep -F 'api.server.start.failed' >&2 || true
    fi
  fi
  if [[ -n "$server" ]]; then docker rm -fv "$server" >/dev/null || true; fi
  if [[ -n "$database" ]]; then docker rm -fv "$database" >/dev/null || true; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null || true; fi
}
trap cleanup EXIT
cargo build --locked -q -p taskies-api --example opaque-session
client="${CARGO_TARGET_DIR:-target}/debug/examples/opaque-session"
stage="Start the isolated database and wait for it to accept connections"
network=$(docker network create "taskies-smoke-$(openssl rand -hex 8)")
export POSTGRES_PASSWORD DB_PASSWORD AUTH_ENCRYPTION_KEY AUTH_OPAQUE_SETUP AUTH_SETUP_TOKEN
POSTGRES_PASSWORD=$(openssl rand -hex 32)
DB_PASSWORD=$POSTGRES_PASSWORD
AUTH_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr '+/' '-_')
AUTH_OPAQUE_SETUP=$("$client" --generate-setup)
AUTH_SETUP_TOKEN=$(openssl rand -hex 32)
public=https://tasks.example.com
database=$(docker run -d --network "$network" --network-alias database \
  -e POSTGRES_PASSWORD -e POSTGRES_DB=taskies "$postgres")
for _ in $(seq 1 60); do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d taskies >/dev/null; then break; fi
  sleep 1
done
docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d taskies
stage="Start Taskies and wait for it to become healthy"
server=$(docker run -d --pull=never --network "$network" --read-only -p 127.0.0.1::3000 \
  --health-interval=2s --health-start-period=10s \
  -e ENVIRONMENT=production -e DB_HOST=database -e DB_PORT=5432 -e DB_SSL=false \
  -e DB_NAME=taskies -e DB_USER=postgres -e DB_PASSWORD \
  -e AUTH_METHODS=password -e AUTH_REGISTRATION=off -e AUTH_PUBLIC_URL="$public" \
  -e AUTH_ENCRYPTION_KEY -e AUTH_OPAQUE_SETUP -e AUTH_SETUP_TOKEN "$image")
base="http://$(docker port "$server" 3000/tcp)"
wait_health() {
  for _ in $(seq 1 60); do
    [[ $(docker inspect -f '{{.State.Running}}' "$server") == true ]] || return 1
    if [[ $(docker inspect -f '{{.State.Health.Status}}' "$server") == "$1" ]]; then return 0; fi
    sleep 1
  done
  echo "Container did not become $1" >&2
  return 1
}
wait_health healthy
stage="Check the Taskies page, route fallback and content security policy"
page=$(curl -fsS "$base/")
[[ "$page" == *'<title>Taskies</title>'* ]]
[[ "$(curl -fsS "$base/auth/callback")" == "$page" ]]
curl -fsSI "$base/" | grep -i '^content-security-policy: .*wasm-unsafe-eval'
stage="Check the built web assets and service worker"
script=$(grep -oE 'src="/static/[^"]+\.js"' <<< "$page" | sed -n '1s/^src="//p' | tr -d '"')
test -n "$script"
curl -fsS "$base$script" >/dev/null
curl -fsS "$base/service-worker.js" >/dev/null
stage="Verify precompressed WebAssembly and ETag revalidation in the image"
wasm=$(find apps/web/dist/static -name '*.wasm.gz' -print -quit)
test -n "$wasm"
wasm=/${wasm#apps/web/dist/}
wasm=${wasm%.gz}
encoded_headers=$(curl -fsSI -H 'Accept-Encoding: gzip' "$base$wasm" | tr -d '\r')
grep -qi '^content-type: application/wasm$' <<< "$encoded_headers"
grep -qi '^content-encoding: gzip$' <<< "$encoded_headers"
grep -qi '^vary: Accept-Encoding$' <<< "$encoded_headers"
identity_sum=$(curl -fsS "$base$wasm" | sha256sum)
gzip_sum=$(curl -fsS --compressed -H 'Accept-Encoding: gzip' "$base$wasm" | sha256sum)
test "$identity_sum" = "$gzip_sum"
etag=$(curl -fsSI "$base/" | tr -d '\r' | sed -n 's/^[Ee][Tt][Aa][Gg]: //p')
test -n "$etag"
test "$(curl -fsS -o /dev/null -w '%{http_code}' -H "If-None-Match: $etag" "$base/")" = 304
if [[ -n "${CHROME_BIN:-}" ]]; then
  stage="Verify the first-open transfer in Chrome"
  node apps/web/tests/scripts/first-open.mjs "$base"
fi
# Register the first administrator, then sign in through the normal OPAQUE client.
stage="Register the first administrator and sign in over OPAQUE"
"$client" "$base" "$AUTH_SETUP_TOKEN" "$public" >/dev/null
stage="Check that readiness fails and liveness stays up when the database stops"
docker stop "$database" >/dev/null
wait_health unhealthy
curl -fsS "$base/health" >/dev/null
echo "Web, sign-in and readiness checks passed"
