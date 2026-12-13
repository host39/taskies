---
name: sandbox-setup
description: Prepare a fresh container or cloud sandbox to build and check this repository (Rust targets, wasm-bindgen, pnpm, Postgres for database tests, WebKitGTK for the Tauri apps). Use at the start of a session on a new machine, or when `make check`, `make test-db`, or `make native-check` fails because a tool, target, or service is missing.
---

# Sandbox Setup

Steps for a fresh Linux container. Run them once per machine, in this order, before `make check`.

## Every Session

1. `pnpm install` (Node.js from `.nvmrc`, pnpm 10). Without `node_modules`, Biome, markdownlint, `tsc`, and the TypeScript tests fail.
2. `make tools`: adds the `wasm32-unknown-unknown` target and installs the `wasm-bindgen` CLI at the version pinned in the `Makefile` (`WASM_BINDGEN`). A different CLI version fails `make wasm`.
3. `make wasm`: builds `packages/wasm/pkg`. `make test` and `make type-check` run it first, but run it yourself after changing `packages/domain` before running web tests alone.
4. `make check`.

## Postgres for `make test-db`

Docker usually cannot run in a sandbox; use a local Postgres 16 server instead (`/usr/lib/postgresql/16/bin`):

```bash
mkdir -p /tmp/pgdata && chown postgres /tmp/pgdata
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D /tmp/pgdata --auth=trust"
su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pgdata -o '-p 5433' -l /tmp/pg.log start"
DATABASE_URL=postgres://postgres@localhost:5433/postgres make test-db
```

Copy `apps/api/.env.sample` to `apps/api/.env.local` first if it is missing (it is gitignored). `make migrate`, `make seed`, and `make test-bruno` change a database and are the developer's to run; when a sandbox cannot run them, rely on the CI jobs that do (Bruno runs in CI against a Postgres service container).

## Tauri Apps (`make native-check`)

Needs WebKitGTK and friends (root): `apt-get install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev file`. A window can be smoke-tested under `xvfb-run`.

## What Only CI Checks

- Android (`apps/apk`, Kotlin in `gen/android`): the Android SDK is usually unreachable from a sandbox, so the Android job in `.github/workflows/native.yml` is the compile check. Read its log after pushing.
- iOS (`apps/ios`) compiles only on macOS runners.
- CI may run a newer stable Clippy than the sandbox; fix what CI reports even when local Clippy is clean.
- Live sync tests (`make test-webdav`, `make test-etesync`, CalDAV) run against service containers in CI.

## Transient Failures

Maven Central 429s, Gradle download errors, and registry timeouts are transient: re-run the failed job once. Anything that fails twice is a real failure; fix it.
