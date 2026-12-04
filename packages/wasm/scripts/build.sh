#!/usr/bin/env bash
# Builds the domain for the browser: compiles taskies-wasm to wasm32 and generates the JS glue
# into packages/wasm/pkg (git-ignored). The backup format (taskies-backup-wasm) is built next to
# it as a module of its own, which the web app loads only on the backup screen. The
# wasm-bindgen CLI must match the crate's pinned version (see Cargo.toml); `make tools` installs
# it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
profile="${WASM_PROFILE:-release}"
cd "$root"

crates=(-p taskies-wasm -p taskies-backup-wasm)
if [[ "$profile" == "release" ]]; then
  # wasm-bindgen reads the target_features section that `strip = true` would remove.
  CARGO_PROFILE_RELEASE_STRIP=false cargo build -q "${crates[@]}" --target wasm32-unknown-unknown --release
else
  cargo build -q "${crates[@]}" --target wasm32-unknown-unknown
fi

for module in taskies_wasm taskies_backup_wasm; do
  wasm-bindgen --target web --out-dir packages/wasm/pkg \
    "target/wasm32-unknown-unknown/$profile/$module.wasm"
done
