#!/usr/bin/env bash
# Sourced by the installed Linux and Android checks. Keep the two databases, issuers
# and registered public clients separate throughout the sign-in and sync checks.
set -euo pipefail
platform=$1
CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --locked -p taskies-api \
  --bin server --no-default-features --features oidc,smtp
api=$(realpath "${CARGO_TARGET_DIR:-target}/debug/server")
source apps/api/tests/support/postgres.sh

dex=dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab
umask 077
work=$(mktemp -d)
providers=()
pids=()
cleanup() {
  local pid
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  docker rm -fv "$database" "${providers[@]}" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

if [[ -n ${AUTHELIA_TEST_DIR:-} ]]; then
  mode=installed
  ln -s "$AUTHELIA_TEST_DIR/ca.pem" "$work/"
  source apps/api/tests/authelia/provider.sh
fi

start_dex() {
  local name="$1" port="$2" provider="$3" folder="$work/$1"
  # Desktop takes an ephemeral loopback port (RFC 8252). Android returns via its own API.
  local callback=""
  if [[ "$platform" == android ]]; then
    callback=", redirectURIs: [\"http://127.0.0.1:$port/api/oidc/app\"]"
  fi
  cat >"$folder/dex.yaml" <<EOF
issuer: http://127.0.0.1:$provider
storage: {type: memory}
web: {http: "0.0.0.0:5556"}
oauth2:
  skipApprovalScreen: true
  responseTypes: [code]
  pkce: {enforce: true, codeChallengeMethodsSupported: [S256]}
staticClients:
  - {id: taskies-$name, name: Taskies $name, public: true$callback}
connectors:
  - {type: mockCallback, id: $name, name: $name}
EOF
  chmod 644 "$folder/dex.yaml"
  local container
  container=$(docker run --detach --rm --log-driver none --publish "127.0.0.1:$provider:5556" \
    --mount "type=bind,source=$folder/dex.yaml,target=/etc/dex/fixture.yaml,readonly" \
    --entrypoint /usr/local/bin/dex "$dex" serve /etc/dex/fixture.yaml)
  providers+=("$container")
  curl -fsS --retry 20 --retry-all-errors --retry-delay 1 --max-time 3 \
    "http://127.0.0.1:$provider/.well-known/openid-configuration" >/dev/null
}

start_account() {
  local name="$1" port="$2" provider="$3" folder="$work/$1"
  local issuer="http://127.0.0.1:$provider" label=Dex server
  local trust=()
  mkdir -p "$folder/attachments"
  if [[ -n ${AUTHELIA_TEST_DIR:-} ]]; then
    local callback=http://127.0.0.1/callback
    if [[ "$platform" == android ]]; then
      callback="http://127.0.0.1:$port/api/oidc/app"
    fi
    label=Authelia
    issuer="https://127.0.0.1:$provider"
    trust=(SSL_CERT_FILE="$work/ca.pem")
    ln -s "$AUTHELIA_TEST_DIR/server.pem" "$AUTHELIA_TEST_DIR/server.key" "$folder/"
    openssl rand -hex 24 >"$folder/password"
    start_provider "$folder" 127.0.0.1 "$provider" "taskies-$name" "$name" \
      "Fixture $name" "$(<"$folder/password")" "$callback"
    # Confirm the endpoint is reachable only with the private trust anchor.
    local status=0
    curl --noproxy '*' --silent --max-time 5 "$issuer/.well-known/openid-configuration" \
      -o /dev/null || status=$?
    test "$status" = 60
  else
    start_dex "$@"
  fi
  docker exec "$database" createdb -U "$DB_USER" "taskies_$name"
  openssl rand -hex 24 >"$folder/setup"
  env -i PATH="$PATH" HOME="$folder" ENVIRONMENT=local HOST=127.0.0.1 PORT="$port" LOG_LEVEL=error \
    AUTH_METHODS=oidc AUTH_PUBLIC_URL="http://127.0.0.1:$port" AUTH_SETUP_TOKEN="$(<"$folder/setup")" \
    AUTH_ENCRYPTION_KEY="$(openssl rand -base64 32 | tr '+/' '-_')" \
    "${trust[@]}" AUTH_OIDC_ISSUER="$issuer" AUTH_OIDC_CLIENT_ID="taskies-$name" \
    AUTH_OIDC_NAME="$label $name" AUTH_OIDC_NEW_ACCOUNTS=active CORS_ALLOWED_ORIGINS=http://127.0.0.1:5487 \
    DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER="$DB_USER" DB_PASSWORD="$DB_PASSWORD" \
    DB_NAME="taskies_$name" ATTACHMENTS_DIR="$folder/attachments" "$api" >"$folder/server.log" 2>&1 &
  server=$!
  pids+=("$server")
  curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 3 \
    "http://127.0.0.1:$port/health/ready" >/dev/null
  kill -0 "$server"
}

start_account one 16580 16581
start_account two 16582 16583
