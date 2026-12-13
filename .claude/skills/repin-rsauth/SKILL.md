---
name: repin-rsauth
description: Move this repository's pinned RSAuth (rsauth) dependency to a newer commit and adapt the code, settings, and docs to its changes. Use when asked to repin, update, or upgrade rsauth, or when a change in rsauth needs to reach Taskies.
argument-hint: "[commit sha, default: rsauth main]"
---

# Repin RSAuth

RSAuth (`https://github.com/host39/rsauth`) is pinned to one commit until its first release: `rsauth = { git = ..., rev = "<sha>", default-features = false }` in the root `Cargo.toml`. Every crate takes it with `workspace = true` and its own features.

1. **Pick the commit.** Use the sha the owner named, or the head of rsauth's `main`: `gh api repos/host39/rsauth/commits/main --jq .sha`. Always pin a full sha, never a branch.
2. **Read what changed.** Compare the old and new commits (`gh api repos/host39/rsauth/compare/<old>...<new>`) and read rsauth's `CHANGELOG.md` "Unreleased" upgrade notes and new ADRs. List every change an application must act on: renamed or removed features, new or renamed `AUTH_*` variables, changed defaults, new migrations, changed routes or contract fields, changed `@rsauth/*` packages.
3. **Repin.** Change `rev` in `Cargo.toml`, run `cargo check --workspace --all-features` to refresh `Cargo.lock`, and update any `@rsauth/*` npm pins the same way.
4. **Adapt.** Rename features (`apps/api/Cargo.toml` maps Taskies sign-in features onto rsauth's), settings (`apps/api/.env.sample`, `docs/env.md`, deployment docs), web calls (`apps/web` auth and vault code), and the wasm crypto bindings (`packages/wasm/crypto`). No compatibility shims: follow the new names only.
5. **Migrations.** rsauth embeds its own migrations in the `auth` schema; the API runs them through `rsauth::migrate`. Nothing to copy, but say in the pull request when the repin brings new ones.
6. **Check.** `make check`, `make test-db` (RSAuth's schema check runs at startup), and the Bruno tests in CI.
7. **Ship.** One pull request, `chore: repin rsauth to <short sha> (<what it brings>)`, with the upgrade notes an operator must follow. Merge when green.

Keep the rsauth rules in mind while adapting: password sign-in is OPAQUE only; each sign-in method is its own Cargo feature; Microsoft, Google, and Apple stay off unless the build and `AUTH_METHODS` both enable them; approving a signup always needs an administrator session.
