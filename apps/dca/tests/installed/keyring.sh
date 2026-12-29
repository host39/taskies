#!/usr/bin/env bash
# Called only on the private bus of a disposable installed_profile.
set -euo pipefail

unset GNOME_KEYRING_CONTROL
python3 -c 'import secrets; print(secrets.token_hex(32), end="")' |
  HOME="${XDG_DATA_HOME:?}" gnome-keyring-daemon --unlock --components=secrets > /dev/null
gdbus wait --session --timeout 10 org.freedesktop.secrets
exec "$@"
