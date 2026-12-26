#!/usr/bin/env bash
# Builds the Copilot plugin (docs/copilot.md) into FOLDER: both modules and the manifest that
# Copilot reads at the root of a repository.
set -euo pipefail

folder="$(realpath -m "${1:?Usage: copilot-plugin.sh FOLDER}")"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
mkdir -p "$folder"

build() {
  # RSAuth's email code check links its OS token issuer, unused here. There is no OS in
  # the plugin. Only Copilot supplies randomness (Api::fill and OPAQUE's getrandom 0.2).
  RUSTFLAGS="${RUSTFLAGS:-} --cfg getrandom_backend=\"unsupported\"" \
    cargo build --locked --profile plugin --target wasm32-unknown-unknown -p taskies-copilot "${@:2}"
  cp "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/plugin/taskies_copilot.wasm" "$folder/$1"
}

build taskies.wasm
build taskies-read-only.wasm --features read-only
node scripts/copilot-plugin.mjs "$folder"
