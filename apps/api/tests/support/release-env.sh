#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../../../.." && pwd)"
cd "$root"
check=(bash scripts/check-release-env.sh)
work="$(mktemp -d)"
trap 'rm -- "$work/oidc" "$work/sample-secret" "$work/open-registration"; rmdir -- "$work"' EXIT

sed -E -e 's/^AUTH_METHODS=.*/AUTH_METHODS=oidc/' \
    -e 's/^AUTH_(OPAQUE|REGISTRATION|EMAIL|PRODUCT|PASSWORD)/# &/' \
    apps/api/.env.production.sample > "$work/oidc"
cp apps/api/.env.production.sample "$work/sample-secret"
awk -F= '$1 == "AUTH_SETUP_TOKEN" { print "# " $0 }' apps/api/.env.sample >> "$work/sample-secret"
sed 's/^AUTH_REGISTRATION=off$/AUTH_REGISTRATION=open/' \
    apps/api/.env.production.sample > "$work/open-registration"

"${check[@]}" apps/api/.env.production.sample "$work/oidc"
for sample in apps/api/.env.sample "$work/sample-secret" "$work/open-registration"; do
    if "${check[@]}" "$sample" 2>/dev/null; then
        printf 'Expected unsafe sample to be rejected: %s\n' "$sample" >&2
        exit 1
    fi
done
