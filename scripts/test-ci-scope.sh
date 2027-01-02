#!/usr/bin/env bash
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/ci-scope.sh"
if [[ $# == 0 ]]; then
  bash "$0" sha1
  bash "$0" sha256
  exit
fi
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd "$fixture"
git init -q --object-format="$1"
git config user.name 'Scope test'
git config user.email 'scope@example.test'
git config commit.gpgsign false

commit() {
  git add -A
  git commit -qm fixture
}
expect() {
  local actual
  actual=$(bash "$script" "$1" "$2" | cut -d= -f2 | paste -sd ' ')
  if [[ "$actual" != "$3" ]]; then
    printf 'Expected Rust, web, Markdown, image, Biome and shell flags %s, got %s\n' "$3" "$actual" >&2
    exit 1
  fi
}

mkdir -p apps/api apps/web/src packages/contracts
touch README.md
commit
base=$(git rev-parse HEAD)
full='true true true true true true'
expect workflow_dispatch "$base" "$full"
expect push invalid "$full"
expect pull_request "$base" "$full"
touch apps/api/server.rs
commit
expect pull_request "$base" 'true false false false false false'
expect pull_request "${base:0:32}" "$full"
if [[ "$1" == sha256 ]]; then
  expect pull_request "${base:0:40}" "$full"
fi
git mv apps/api/server.rs apps/web/src/page.tsx
commit
expect push HEAD "$full"
expect push "$(git rev-parse HEAD^)" 'true true false false false false'
git rm -q apps/web/src/page.tsx
commit
expect push "$(git rev-parse HEAD^)" 'true true false false false false'
mkdir -p apps/api/tests/support
touch apps/api/tests/support/request.mjs
commit
expect push "$(git rev-parse HEAD^)" 'true false false false true false'
touch apps/api/tests/support/setup.sh
commit
expect push "$(git rev-parse HEAD^)" 'true false false false false true'
touch packages/contracts/schema.rs
commit
expect push "$(git rev-parse HEAD^)" 'true true false false false false'
touch apps/api/Dockerfile
commit
expect push "$(git rev-parse HEAD^)" 'true false false true false false'
mkdir -p apps/web
touch apps/web/rsbuild.config.ts
commit
expect push "$(git rev-parse HEAD^)" 'true true false true false false'
mkdir -p apps/web/scripts
touch apps/web/scripts/precompress.mjs
commit
expect push "$(git rev-parse HEAD^)" 'true true false true false false'
mkdir -p apps/web/tests/{scripts,support}
for check in scripts/first-open.mjs support/browser.mjs; do
  touch "apps/web/tests/$check"
  commit
  expect push "$(git rev-parse HEAD^)" "true true false true false false"
done
touch 'new notes.md'
commit
expect push "$(git rev-parse HEAD^)" 'false false true false false false'
# The WebAssembly modules are built from the same lock file.
touch Cargo.lock
commit
expect push "$(git rev-parse HEAD^)" 'true true false true false false'
# Crates the web app runs as WebAssembly select both; server-only crates select Rust.
for crate in domain wasm/caldav backup caldav crypto etesync storage tools; do
  mkdir -p "packages/$crate"
  touch "packages/$crate/lib.rs"
  commit
  expect push "$(git rev-parse HEAD^)" 'true true false false false false'
done
for crate in apps/mcp apps/copilot packages/client packages/http; do
  mkdir -p "$crate"
  touch "$crate/lib.rs"
  commit
  expect push "$(git rev-parse HEAD^)" 'true false false false false false'
done
touch packages/domain/Cargo.toml
commit
expect push "$(git rev-parse HEAD^)" 'true true false true false false'
touch unknown
commit
expect push "$(git rev-parse HEAD^)" "$full"
