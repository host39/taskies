#!/usr/bin/env bash
set -euo pipefail

source apps/dca/tests/installed/install-server.sh
source apps/api/tests/support/postgres.sh
bash apps/web/tests/support/taskies-server.sh \
  xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/encrypted_attachment.py /usr/bin/taskies
