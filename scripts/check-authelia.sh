#!/usr/bin/env bash
# The Authelia-only server build (`taskies-api` with only the `oidc` sign-in method and the SMTP
# mailer, docs/env.md "Authelia-Only Build") must hold no code of another sign-in method. This
# lints that feature set without warnings (no Taskies code left behind for a method that is not
# there) and checks that its dependency graph has no crate of another method. Runs in CI and in
# the release job before the build is packaged.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

features="oidc,smtp"

cargo clippy --locked -p taskies-api --no-default-features --features "$features" --bins --quiet \
  -- -D warnings

graph="$(cargo tree --locked -p taskies-api --no-default-features --features "$features" \
  -e normal --prefix none --format '{p}')"

# Crates of password (OPAQUE), passkey and security keys (WebAuthn), and Microsoft sign-in.
failed=0
for crate in rsauth-opaque opaque-ke rsauth-webauthn rsauth-microsoft; do
  if grep -q "^$crate v" <<< "$graph"; then
    echo "check-authelia: the Authelia-only build pulls in $crate" >&2
    failed=1
  fi
done

[ "$failed" = 0 ] && echo "check-authelia: the Authelia-only build has only OpenID Connect sign-in"
exit "$failed"
