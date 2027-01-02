#!/usr/bin/env bash
# Sourced by the browser and installed tests with a private work directory and PID list.
: "${work:?}" "${mode:?}"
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
  cd "$work" || exit
  printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check
  tar -xzf "$archive" authelia
  unlink "$archive"
)

ready() {
  local url="$1" pid="$2"
  shift 2
  for _ in {1..40}; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if curl --noproxy '*' --fail --silent --max-time 2 "$@" "$url" >/dev/null; then return; fi
    sleep 1
  done
  printf 'Fixture endpoint did not become ready: %s\n' "$url" >&2
  return 1
}

start_provider() {
  local directory="$1" host="$2" port="$3" client="$4" username="$5" label="$6" password="$7"
  local digest callback=${8:-http://127.0.0.1:5487/auth/callback}
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$directory/oidc.key" 2>/dev/null
  awk -v callback="$callback" -v mode="$mode" -v key="$directory/oidc.key" -v host="$host" -v port="$port" -v client="$client" '
    /:5487\/auth\/callback/ { print "          - \"" callback "\""; next }
    /^session:$/ && mode == "installed" { print; print "  name: " client; next }
    /:5489\/callback/ && mode != "hosted" { next }
    /%%OIDC_SIGNING_KEY%%/ { while ((getline line < key) > 0) print "          " line; close(key); next }
    /domain: "127\.0\.0\.1"/ { sub(/127\.0\.0\.1/, host) }
    { gsub(/127\.0\.0\.1:5485/, host ":" port); sub(/taskies-smoke/, client); print }
  ' "$(dirname "${BASH_SOURCE[0]}")/provider.yml" > "$directory/configuration.yml"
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
    cd "$directory" || exit
    exec env -i "${provider_env[@]}" "$work/authelia" --config configuration.yml
  ) > "$directory/provider.log" 2>&1 &
  pids+=("$!")
  ready "https://$host:$port/.well-known/openid-configuration" "$!" --cacert "$work/ca.pem"
}
