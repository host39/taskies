#!/usr/bin/env bash
# Only skip checks for positively identified paths. Include both sides of renames.
set -eu

classify() (
  case "$1" in
    push|pull_request) ;;
    *) return 1 ;;
  esac
  [[ "$2" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || return 1
  # Only accept a full commit ID in this checkout's object format.
  [[ "$(git rev-parse --verify "$2^{commit}" 2>/dev/null)" == "$2" ]] || return 1
  git merge-base --is-ancestor "$2" HEAD 2>/dev/null || return 1

  paths=$(mktemp) || return 1
  trap 'rm -f -- "$paths"' EXIT
  git diff --no-renames --name-only -z "$2" HEAD -- > "$paths" || return 1
  [[ -s "$paths" ]] || return 1
  rust=false web=false markdown=false image=false biome=false shell=false
  while IFS= read -r -d '' path; do
    case "$path" in
      *.sh|.husky/pre-push|scripts/delete-merged-branch) shell=true ;;
    esac
    case "$path" in
      *.md) markdown=true ;;
      apps/api/Dockerfile|.dockerignore|apps/api/src/helpers/web.rs|apps/api/src/bin/*|packages/database/migrations/*|packages/database/build.rs|\
      Cargo.lock|Cargo.toml|rust-toolchain.toml|.cargo/*|apps/api/Cargo.toml|apps/copilot/Cargo.toml|\
      apps/mcp/Cargo.toml|packages/*/Cargo.toml)
        rust=true image=true
        case "$path" in
          packages/contracts/*|packages/domain/*|packages/wasm/*|packages/backup/*|packages/caldav/*|\
          packages/crypto/*|packages/etesync/*|packages/storage/*|packages/tools/*|Cargo.lock|Cargo.toml|\
          rust-toolchain.toml|.cargo/*) web=true ;;
        esac ;;
      # The sync tests in the Rust job run the web app against the API.
      apps/web/tests/scripts/first-open.mjs|apps/web/tests/support/browser.mjs|\
      apps/web/rsbuild.config.ts|apps/web/pwa/plugin.ts|apps/web/scripts/precompress.mjs|apps/web/package.json) rust=true web=true image=true ;;
      apps/web/*) rust=true web=true ;;
      apps/api/tests/*.mjs) rust=true biome=true ;;
      apps/api/*|apps/copilot/*|apps/mcp/*|packages/client/*|packages/core/*|packages/database/*|\
      packages/logger/*|packages/http/*|packages/middleware/*)
        rust=true ;;
      rustfmt.toml) rust=true ;;
      # The web app runs these as WebAssembly (or shares their types).
      packages/contracts/*|packages/domain/*|packages/wasm/*|packages/backup/*|packages/caldav/*|\
      packages/crypto/*|packages/etesync/*|packages/storage/*|packages/tools/*) rust=true web=true ;;
      *) return 1 ;;
    esac
  done < "$paths"
  printf 'rust=%s\nweb=%s\nmarkdown=%s\nimage=%s\nbiome=%s\nshell=%s\n' \
    "$rust" "$web" "$markdown" "$image" "$biome" "$shell"
)

classify "${1-}" "${2-}" || printf 'rust=true\nweb=true\nmarkdown=true\nimage=true\nbiome=true\nshell=true\n'
