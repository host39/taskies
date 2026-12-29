#!/usr/bin/env bash
# Run only on a disposable Linux host with the desktop .deb built from this checkout.
set -euo pipefail

command -v google-chrome
source apps/dca/tests/installed/install-server.sh
source apps/api/tests/oidc/servers.sh desktop
xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/oidc.py /usr/bin/taskies "$database" "$work"
