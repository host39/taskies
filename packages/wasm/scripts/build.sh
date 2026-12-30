#!/usr/bin/env bash
# Builds the domain for the browser: compiles taskies-wasm to wasm32 and generates the JS glue
# into packages/wasm/pkg (git-ignored). The backup format (taskies-backup-wasm) is built next to
# it as a module of its own, which the web app loads only on the backup screen, and so are CalDAV
# sync (taskies-caldav-wasm), loaded only for CalDAV accounts, EteSync sync (taskies-etesync-wasm), loaded only for EteSync accounts, and end-to-end
# encryption (taskies-crypto-wasm), loaded for Taskies accounts, and the MCP tools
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
build -p taskies-caldav-wasm

target="${CARGO_TARGET_DIR:-target}"
for module in taskies_wasm taskies_backup_wasm taskies_caldav_wasm taskies_etesync_wasm taskies_crypto_wasm taskies_tools_wasm; do
  wasm-bindgen --target web --out-dir packages/wasm/pkg \
    "$target/wasm32-unknown-unknown/$profile/$module.wasm"
done

# The browser key store comes from @rsauth/vault/kept. Its package imports the
# upstream binding, so build it from Cargo's pinned checkout with the same CLI.
rsauth_manifest="$(cargo metadata --locked --format-version 1 --filter-platform wasm32-unknown-unknown |
  node --input-type=module -e '
    const metadata = JSON.parse(await import("node:fs").then(fs => fs.readFileSync(0, "utf8")));
    const dependency = metadata.packages.find(pkg => pkg.name === "rsauth" && pkg.source?.startsWith("git+"));
    if (!dependency) throw new Error("Cannot locate the pinned RSAuth checkout");
    const { resolve, dirname } = await import("node:path");
    console.log(resolve(dirname(dependency.manifest_path), "../../Cargo.toml"));
  ')"
vault_package="$(node --input-type=module -e '
  const { createRequire } = await import("node:module");
  const { resolve, dirname } = await import("node:path");
  const require = createRequire(resolve("apps/web/package.json"));
  console.log(dirname(require.resolve("@rsauth/vault/package.json")));
')"
# A restored Cargo cache can contain the same WASM filename from an older RSAuth pin.
vault_revision="$(git -C "$(dirname "$rsauth_manifest")" rev-parse HEAD)"
vault_target="$(realpath -m "$target")/rsauth-vault/$vault_revision"
CARGO_PROFILE_RELEASE_STRIP=false cargo build -q --locked --manifest-path "$rsauth_manifest" \
  --target-dir "$vault_target" --target wasm32-unknown-unknown --release -p rsauth-vault-wasm
wasm-bindgen --target web --out-dir "$vault_package/pkg" \
  "$vault_target/wasm32-unknown-unknown/release/rsauth_vault_wasm.wasm"
