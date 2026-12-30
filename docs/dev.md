# Development

How to build and run Taskies from a checkout, and how the code is laid out. The roadmap is in the [GitHub issues](https://github.com/host39/taskies/issues), and the stack is recorded in [ADR 005](./adr/005-cross-platform-stack.md).

The task rules live once in Rust (`packages/domain`): the web app runs them as WebAssembly, and the desktop and mobile apps (Tauri 2 around the same React UI) and the server run them natively.

## Prerequisites

- Rust stable (see `rust-toolchain.toml`; rustup installs it on first build), plus the `wasm32-unknown-unknown` target and the matching `wasm-bindgen` CLI: `make tools` installs both
- A C compiler (`build-essential` on Debian and Ubuntu, the Xcode command line tools on macOS): rustls's aws-lc-rs provider, which gives every TLS client the hybrid post-quantum key exchange, builds the AWS-LC C library (`aws-lc-sys`)
- Node.js 22 (see `.nvmrc`) and pnpm 10
- Docker (for the local Postgres database)
- Make (optional, recommended)
- Optional: [`watchexec`](https://github.com/watchexec/watchexec) (`cargo install --locked watchexec-cli`) to restart the API on change

## Quick Start

```bash
make setup          # install, copy .env.local files, start Postgres, migrate + seed
make dev            # Postgres, API on :3000 + web on :4000
```

Open <http://localhost:4000>; the home page calls the API's `/health` endpoint and shows its status. The OpenAPI document is at <http://localhost:3000/doc>.

The API signs in with [rsauth](https://github.com/atb00ker/rsauth): passwords, OpenID Connect (Authelia), and email codes and links, as `AUTH_METHODS` picks. Passwords use OPAQUE, so the server never sees them; `apps/api/.env.local` needs `AUTH_PUBLIC_URL` (the API's address, `http://localhost:3000`), `AUTH_OPAQUE_KEY` and `AUTH_ENCRYPTION_KEY` (the sample has local values). Locally, the first account registers with the setup token from `apps/api/.env.local` (`AUTH_SETUP_TOKEN`); later sign-ups are open there, and every mail (sign-in codes, password recovery, signup requests) goes to the Mailpit catcher that `make dev` starts, at <http://localhost:8025>. See [docs/env.md](./env.md#authentication) and [docs/sync.md](./sync.md). AI clients connect to the MCP server `taskies-mcp` described in [docs/mcp.md](./mcp.md), and the in-app AI helper is described in [docs/assistant.md](./assistant.md).

For a single app:

```bash
make dev-api        # starts Postgres, API only on :3000
make dev-web        # web only on :4000
```

## Make Commands

| Command | Description |
| --- | --- |
| `make tools` | Install the wasm32 target and the matching `wasm-bindgen` CLI (once) |
| `make install` | Install pnpm and Cargo dependencies, then build the domain to WebAssembly |
| `make wasm` | Rebuild the domain to WebAssembly (`packages/wasm/pkg`) after changing `packages/domain` |
| `make update` | Update dependencies within semver ranges |
| `make update-latest` | Update pnpm dependencies to latest stable; bump Cargo versions in `Cargo.toml` by hand |
| `make setup` | Install, copy env, start DB, migrate, seed |
| `make dev` | Start Postgres, then run API + web in parallel |
| `make dev-api` | Start Postgres, then run the API only |
| `make dev-web` | Run the web dev server only |
| `make migrate` | Apply migrations + readonly grants |
| `make seed` | Apply local SQL seed files |
| `make migrations` | Scaffold a migration pair (`name=create_widgets`) |
| `make contracts` | Regenerate TypeScript bindings from the Rust contracts and the domain types |
| `pnpm db:stop` / `pnpm db:reset` | Stop or reset the Postgres container |
| `make test` | Rust and TypeScript unit tests |
| `make check` | Format, lint, type-check, test, and check dependency boundaries |
| `make test-sync` | Two-device sync tests against this checkout's API (needs Postgres and `psql`) |
| `make test-caldav` / `make test-etesync` | Live sync tests against a CalDAV or Etebase server |
| `make audit` | Dependency advisories, licenses, and sources |
| `bash scripts/test-bruno.sh` | Bruno API tests (starts the API if needed) |
| `bash scripts/with-env.sh apps/api/.env.local bash packages/storage/tests/run-s3.sh cargo test --workspace -- --ignored --skip write_fixture` | PostgreSQL and S3 integration tests on Linux x86-64 |
| `bash packages/storage/tests/run-s3.sh` | S3 storage round trip on Linux x86-64 |
| `make build` | Release binaries + production web bundle |
| `make clean` | Wipe build output, dependencies, and the database volume |
| `make desktop` / `make apk` | Build the desktop packages or the Android debug APK (`native.mk`) |
| `make native-check` | rustfmt, Clippy, and tests of the Tauri apps (needs WebKitGTK) |
| `make dev-desktop` | Run the desktop app against the web dev server |

After `make update` or `make update-latest`, run `make check` to catch breaking changes.

## Package Map

| Path | Role |
| --- | --- |
| `apps/api` | axum HTTP adapter: composition root (`helpers/bootstrap.rs`), OpenAPI routes, `server` binary |
| `apps/mcp` | `taskies-mcp`: the MCP server, an app of its own and a sync client of the API (`docs/mcp.md`); stdio on the device (unlocks the rsauth vault, runs `taskies-tools` on decrypted records) and HTTP hosted beside the API |
| `apps/copilot` | The plugin for Copilot (`docs/copilot.md`): the MCP tools as WebAssembly on the user's device, built by `scripts/copilot-plugin.sh` |
| `apps/dca` | Tauri 2 shell for Linux, Windows, macOS (`apps/dca/README.md`): the web build in a web view, tray, autostart, notifications, quick capture window |
| `apps/apk` | Tauri 2 shell for Android (`apps/apk/README.md`): widgets, alarms, the Android project in `gen/android` |
| `apps/web` | Rsbuild + React Router SPA: the Taskies UI for the browser and every Tauri app |
| `packages/native` | Shared Rust for the Tauri shells (`packages/native/README.md`): SQLite store, store commands, app setup; root of the shells' own Cargo workspace, checked with `make native-check` |
| `packages/domain` | Shared task rules (`Task`, `Project`, commands, later recurrence, filters, defaults): pure Rust, no IO, builds for wasm32 |
| `packages/wasm` | wasm-bindgen bindings to the domain + `@taskies/wasm` (typed wrapper in `ts/index.ts`, generated types in `ts/generated/`) |
| `packages/backup` | Backup format (`docs/backup.md`): ZIP + readable JSON, age encryption, import planning; bytes in, bytes out, builds for wasm32 |
| `packages/caldav` | CalDAV sync without the network (`docs/sync.md`): iCalendar parse and print, `Task` to `VTODO` mapping, WebDAV bodies and multistatus parsing, sync plans; builds for wasm32 |
| `packages/etesync` | EteSync without the network (`docs/sync.md`, "EteSync"): the Etebase protocol on RustCrypto (keys, encryption, MessagePack bodies), randomness passed in; builds for wasm32 |
| `packages/wasm/etesync` | Bindings to EteSync, a separate module loaded on demand: `@taskies/wasm/etesync` (`ts/etesync.ts`) |
| `packages/wasm/caldav` | Bindings to CalDAV sync, a separate module loaded on demand: `@taskies/wasm/caldav` (`ts/caldav.ts`) |
| `packages/wasm/backup` | Bindings to the backup format, a separate module loaded on demand: `@taskies/wasm/backup` (`ts/backup.ts`) |
| `packages/crypto` | End-to-end encryption (`docs/e2ee.md`): the labels of Taskies on rsauth's record and file formats; randomness passed in, no IO, builds for wasm32 |
| `packages/wasm/crypto` | Bindings to end-to-end encryption, a separate module loaded on demand: `@taskies/wasm/crypto` (`ts/crypto.ts`) |
| `packages/client` | What `apps/mcp` and `apps/copilot` share as clients of the API: sign-in, the key vault, sealed records, shared lists, sync; no IO, builds for wasm32 |
| `packages/tools` | MCP tools and their JSON-RPC messages (`docs/mcp.md`): records in, writes out, no IO, builds for wasm32; `taskies-mcp`, the plugin for Copilot, the desktop MCP server and the AI helper run it on local records (`packages/wasm/tools`) |
| `packages/core` | Server services, repository traits (ports), `DomainError` |
| `packages/database` | Postgres pool, env parsing, sqlx migrations, seed, repository implementations, `migrate` and `seed` binaries |
| `packages/contracts` | Shared DTOs: Rust structs (source of truth, OpenAPI schemas) + generated TS types + Zod schemas |
| `packages/middleware` | CORS, the `Caller` extractor for RSAuth's guard, error handler, request id, request logger, `JsonBody` and `PathParams` extractors |
| `packages/logger` | tracing subscriber setup |

## Environment Variables

See [docs/env.md](./env.md) for the full reference. `make setup` copies `apps/api/.env.sample` to `apps/api/.env.local` and `apps/web/.env.example` to `apps/web/.env.local`.

## Claude Code

See [CLAUDE.md](../CLAUDE.md). Rules in `.claude/rules/*.md` apply by path, and skills in `.claude/skills/` run on demand.
