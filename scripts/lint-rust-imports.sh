#!/usr/bin/env bash
# Enforces absolute Rust paths in imports and inline references. Test modules can open with
# `use super::*;` in an inline module or a test file included with `#[path]`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

matches="$(grep -rnE --include='*.rs' --exclude-dir=target --exclude-dir=node_modules \
  '(^|[^[:alnum:]_])super[[:space:]]*::' apps packages |
  grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|use[[:space:]]+super[[:space:]]*::\*;[[:space:]]*$)' || true)"

if [[ -n "$matches" ]]; then
  echo "Use crate:: paths instead of super:: (see .claude/rules/rust-imports.md):" >&2
  echo "$matches" >&2
  exit 1
fi
