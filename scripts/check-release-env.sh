#!/usr/bin/env bash
set -euo pipefail

if (( $# == 0 )); then
    printf '%s\n' 'Pass each packaged API environment sample.' >&2
    exit 2
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
for sample in "$@"; do
    awk -F= '
        FNR == NR {
            if ($1 ~ /^AUTH_(SETUP_TOKEN|ENCRYPTION_KEY|OPAQUE_KEY(_PREVIOUS)?|EMAIL_SECRET)$/ && NF > 1) {
                local_secret[substr($0, index($0, "=") + 1)] = 1
            }
            next
        }
        {
            for (secret in local_secret) {
                if (length(secret) && index($0, secret)) failed = 1
            }
        }
        $1 == "ENVIRONMENT" {
            environments++
            if ($2 != "production" || NF != 2) failed = 1
        }
        $1 == "AUTH_REGISTRATION" && ($2 != "off" || NF != 2) { failed = 1 }
        $1 ~ /^(AUTH_(SETUP_TOKEN|ENCRYPTION_KEY|OPAQUE_KEY(_PREVIOUS)?|EMAIL_SECRET)|DB_(READONLY_)?PASSWORD|DATABASE_URL)$/ {
            if (NF > 1 && substr($0, index($0, "=") + 1) ~ /[^[:space:]]/) failed = 1
        }
        END { exit(failed || environments != 1) }
    ' "$root/apps/api/.env.sample" "$sample" || {
        printf 'Unsafe API environment sample: %s\n' "$sample" >&2
        exit 1
    }
done
