#!/usr/bin/env bash
# Builds the domain for the browser: compiles taskies-wasm to wasm32 and generates the JS glue
# into packages/wasm/pkg (git-ignored). The backup format (taskies-backup-wasm) is built next to
# it as a module of its own, which the web app loads only on the backup screen, and so are CalDAV
# sync (taskies-caldav-wasm), loaded only for CalDAV accounts, WebDAV folder sync
# (taskies-webdav-wasm, built with CalDAV, whose WebDAV code it uses), loaded only for WebDAV
# accounts, EteSync sync (taskies-etesync-wasm), loaded only for EteSync accounts, and end-to-end
# encryption (taskies-crypto-wasm), loaded only for Taskies accounts with encryption on, and the MCP tools
# (taskies-tools-wasm), loaded only when the desktop app serves AI apps. CalDAV builds in a cargo run of
# its own so its bundled time zone database (a jiff feature) does not reach the other modules
# through feature unification. The wasm-bindgen CLI must match the crate's pinned version (see Cargo.toml); `make tools` installs
# it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
profile="${WASM_PROFILE:-release}"
cd "$root"

build() {
  if [[ "$profile" == "release" ]]; then
    # wasm-bindgen reads the target_features section that `strip = true` would remove.
    CARGO_PROFILE_RELEASE_STRIP=false cargo build -q "$@" --target wasm32-unknown-unknown --release
  else
    cargo build -q "$@" --target wasm32-unknown-unknown
  fi
}

build -p taskies-wasm -p taskies-backup-wasm -p taskies-crypto-wasm -p taskies-etesync-wasm -p taskies-tools-wasm
build -p taskies-caldav-wasm -p taskies-webdav-wasm

target="${CARGO_TARGET_DIR:-target}"
for module in taskies_wasm taskies_backup_wasm taskies_caldav_wasm taskies_webdav_wasm taskies_etesync_wasm taskies_crypto_wasm taskies_tools_wasm; do
  wasm-bindgen --target web --out-dir packages/wasm/pkg \
    "$target/wasm32-unknown-unknown/$profile/$module.wasm"
done
