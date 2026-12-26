#!/usr/bin/env bash
# Real Authelia, PostgreSQL, Chromium, and the built Taskies apps.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
api="${AUTHELIA_TEST_API:-$repo/target/release/server}"
chrome="${CHROME_BIN:-chromium}"
postgres="${AUTHELIA_TEST_POSTGRES_CONTAINER:?set this to the disposable Postgres test container}"
provider_port=5485
api_port=5486
web_port=5487
second_api_port=5489
second_provider_host=127.0.0.3
second_provider_port=5490
mode="${AUTHELIA_TEST_MODE:-oidc}"
proxy="${AUTHELIA_TEST_PROXY:-node}"
public_api="http://127.0.0.1:$api_port"
forward_env=()
case "$mode" in
  oidc|multi|hosted) methods=oidc ;;
  forward)
    methods=oidc,forward
    public_api="https://127.0.0.1:5488"
    forward_env=(AUTH_FORWARD_PROVIDER=authelia AUTH_FORWARD_PROXIES=127.0.0.2)
    ;;
  *) printf 'Unsupported test mode: %s\n' "$mode" >&2; exit 1 ;;
esac
case "$mode:$proxy" in
  oidc:node|multi:node|hosted:node|forward:node|forward:caddy) ;;
  *) printf 'Use AUTHELIA_TEST_PROXY=caddy only in forward mode.\n' >&2; exit 1 ;;
esac
if [[ "$proxy" == caddy ]]; then
  # Docker Official Image, 2.11.9-alpine. Resolve it before creating the test database.
  caddy_image="caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0"
  if ! docker image inspect "$caddy_image" >/dev/null 2>&1; then
    docker pull --quiet "$caddy_image"
  fi
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/taskies-authelia.XXXXXXXX")"
db="taskies_oidc_$(openssl rand -hex 8)"
databases=()
proxy_container=""
pids=()

cleanup() {
  local pid
  local failed=0
  if [[ -n "$proxy_container" ]]; then
    docker rm --force "$proxy_container" >/dev/null 2>&1 || true
  fi
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  local database
  for database in "${databases[@]}"; do
    docker exec "$postgres" sh -c 'dropdb -U "$POSTGRES_USER" "$1"' sh "$database" || failed=1
  done
  rm -r -- "$work"
  return "$failed"
}
trap cleanup EXIT

test -x "$api"
command -v "$chrome" >/dev/null
test -f "$repo/apps/web/dist/index.html"

version=v4.39.28
archive="authelia-$version-linux-amd64.tar.gz"
checksum=e8ad9ff965cbf3b93138945e13cb4b7874c999c254772b2bb77952863177699c
if [[ -n "${AUTHELIA_TEST_ARCHIVE:-}" ]]; then
  cp "$AUTHELIA_TEST_ARCHIVE" "$work/$archive"
else
  curl --fail --silent --show-error --location --retry 2 \
    "https://github.com/authelia/authelia/releases/download/$version/$archive" -o "$work/$archive"
fi
(
  cd "$work"
  printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check
  tar -xzf "$archive" authelia
  unlink "$archive"
)

# Only the disposable API trusts this generated CA. Chrome pins the signed leaf's public key.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Taskies smoke test CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$work/server.key" -out "$work/server.csr" 2>/dev/null
cat > "$work/server.ext" <<'EXTENSIONS'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1,IP:127.0.0.3
EXTENSIONS
openssl x509 -req -in "$work/server.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" \
  -CAcreateserial -days 1 -extfile "$work/server.ext" -out "$work/server.pem" 2>/dev/null
fingerprint="$(openssl x509 -in "$work/server.pem" -pubkey -noout |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)"

ready() {
  local attempt url="$1" pid="$2"
  shift 2
  for attempt in {1..40}; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if curl --noproxy '*' --fail --silent --max-time 2 "$@" "$url" >/dev/null; then return; fi
    sleep 1
  done
  printf 'Fixture endpoint did not become ready: %s\n' "$url" >&2
  return 1
}

start_provider() {
  local directory="$1" host="$2" port="$3" client="$4" username="$5" label="$6" password="$7"
  local digest
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$directory/oidc.key" 2>/dev/null
  awk -v mode="$mode" -v key="$directory/oidc.key" -v host="$host" -v port="$port" -v client="$client" '
    /:5489\/callback/ && mode != "hosted" { next }
    /%%OIDC_SIGNING_KEY%%/ { while ((getline line < key) > 0) print "          " line; close(key); next }
    /domain: "127\.0\.0\.1"/ { sub(/127\.0\.0\.1/, host) }
    { gsub(/127\.0\.0\.1:5485/, host ":" port); sub(/taskies-smoke/, client); print }
  ' "$here/provider.yml" > "$directory/configuration.yml"
  digest="$("$work/authelia" crypto hash generate argon2 --password "$password" |
    sed -n 's/^Digest: //p')"
  test -n "$digest"
  cat > "$directory/users.yml" <<YAML
users:
  $username:
    displayname: '$label'
    email: '$username@example.test'
    password: '$digest'
    groups: ['fixture']
YAML
  local provider_env=(
    PATH="$PATH" HOME="$directory"
    AUTHELIA_SESSION_SECRET="$(openssl rand -hex 32)"
    AUTHELIA_STORAGE_ENCRYPTION_KEY="$(openssl rand -hex 32)"
    AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET="$(openssl rand -hex 32)"
    AUTHELIA_IDENTITY_PROVIDERS_OIDC_HMAC_SECRET="$(openssl rand -hex 32)"
  )
  (cd "$directory" && env -i "${provider_env[@]}" "$work/authelia" config validate --config configuration.yml)
  (
    cd "$directory"
    exec env -i "${provider_env[@]}" "$work/authelia" --config configuration.yml
  ) > "$directory/provider.log" 2>&1 &
  pids+=("$!")
  ready "https://$host:$port/.well-known/openid-configuration" "$!" --cacert "$work/ca.pem"
}

start_api() {
  local directory="$1" port="$2" origin="$3" issuer="$4" client="$5" label="$6" database="$7" setup="$8"
  docker exec "$postgres" sh -c 'createdb -U "$POSTGRES_USER" "$1"' sh "$database"
  databases+=("$database")
  env -i PATH="$PATH" HOME="$directory" SSL_CERT_FILE="$work/ca.pem" ENVIRONMENT=local \
    HOST=127.0.0.1 PORT="$port" LOG_LEVEL=error \
    AUTH_METHODS="$methods" AUTH_PUBLIC_URL="$origin" "${forward_env[@]}" \
    AUTH_SETUP_TOKEN="$setup" AUTH_ENCRYPTION_KEY="$(openssl rand -base64 32 | tr "+/" "-_")" \
    AUTH_OIDC_ISSUER="$issuer" AUTH_OIDC_CLIENT_ID="$client" \
    AUTH_OIDC_NAME="$label" AUTH_OIDC_NEW_ACCOUNTS=active \
    CORS_ALLOWED_ORIGINS="http://127.0.0.1:$web_port" \
    DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME="$database" DB_USER=postgres DB_PASSWORD=postgres \
    ATTACHMENTS_DIR="$directory/attachments" "$api" > "$directory/api.log" 2>&1 &
  pids+=("$!")
  ready "http://127.0.0.1:$port/health/ready" "$!"
}

password="$(openssl rand -hex 24)"
setup="$(openssl rand -hex 24)"
start_provider "$work" 127.0.0.1 "$provider_port" taskies-smoke smoke 'OIDC Smoke User' "$password"
start_api "$work" "$api_port" "$public_api" "https://127.0.0.1:$provider_port" taskies-smoke Authelia "$db" "$setup"

second_env=()
if [[ "$mode" == multi ]]; then
  second="$work/second"
  mkdir "$second"
  ln -s "$work/server.pem" "$work/server.key" "$second/"
  second_password="$(openssl rand -hex 24)"
  second_setup="$(openssl rand -hex 24)"
  start_provider "$second" "$second_provider_host" "$second_provider_port" taskies-second other-smoke 'OIDC Second User' "$second_password"
  start_api "$second" "$second_api_port" "http://127.0.0.1:$second_api_port" \
    "https://$second_provider_host:$second_provider_port" taskies-second 'Second Authelia' "${db}_second" "$second_setup"
  second_env=(OIDC_SECOND_SETUP="$second_setup" OIDC_SECOND_PASSWORD="$second_password")
fi

(
  cd "$repo/apps/web"
  exec node_modules/.bin/rsbuild preview --host 127.0.0.1 --port "$web_port"
) > "$work/web.log" 2>&1 &
pids+=("$!")

ready "http://127.0.0.1:$web_port/settings/accounts" "$!"

if [[ "$mode" == forward ]]; then
  if [[ "$proxy" == caddy ]]; then
    # The host network reaches loopback fixtures without opening them to other hosts.
    proxy_container="$db-caddy"
    docker run --rm --pull never --name "$proxy_container" --network host --read-only \
      --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
      --tmpfs /config:mode=1777,noexec,nosuid,nodev --tmpfs /data:mode=1777,noexec,nosuid,nodev \
      --mount "type=bind,source=$here/Caddyfile,target=/fixture/Caddyfile,readonly" \
      --mount "type=bind,source=$work/ca.pem,target=/fixture/ca.pem,readonly" \
      --mount "type=bind,source=$work/server.pem,target=/fixture/server.pem,readonly" \
      --mount "type=bind,source=$work/server.key,target=/fixture/server.key,readonly" \
      --mount "type=bind,source=$repo/apps/web/dist,target=/srv/web,readonly" \
      "$caddy_image" caddy run --config /fixture/Caddyfile --adapter caddyfile \
      > "$work/proxy.log" 2>&1 &
  else
    env -i PATH="$PATH" NODE_EXTRA_CA_CERTS="$work/ca.pem" \
      node "$here/proxy.mjs" "$work" > "$work/proxy.log" 2>&1 &
  fi
  pids+=("$!")
  ready "$public_api/health/ready" "$!" --cacert "$work/ca.pem"
  # The API still owns bearer authentication for client routes outside the protected exchange.
  status="$(curl --silent --cacert "$work/ca.pem" -o /dev/null -w '%{http_code}' \
    "$public_api/api/v1/sync/status")"
  test "$status" = 401
fi

browser_env=(AUTHELIA_TEST_MODE="$mode" CHROME_BIN="$chrome" OIDC_SETUP="$setup" OIDC_PASSWORD="$password")
if [[ "$mode" == hosted ]]; then
  # The test starts the hosted router, then drives the same web sign-in and an MCP read.
  cd "$repo"
  env "${browser_env[@]}" AUTHELIA_TEST_DIR="$work" AUTHELIA_TEST_PIN="$fingerprint" \
    cargo test --locked -p taskies-mcp --lib client::authelia::hosted_mcp_chromium_authelia \
    -- --ignored --exact --nocapture
  test -f "$work/mcp-connected"
else
  env "${browser_env[@]}" "${second_env[@]}" node "$here/browser.mjs" "$work" "$fingerprint"
fi
