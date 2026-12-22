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

The API signs in with [rsauth](https://github.com/atb00ker/rsauth): passwords, OpenID Connect (Authelia), and email codes and links, as `AUTH_METHODS` picks. Passwords use OPAQUE, so the server never sees them; `apps/api/.env.local` needs `AUTH_OPAQUE_SETUP` and `AUTH_ENCRYPTION_KEY` (the sample has local values). Locally, the first account registers with the setup token from `apps/api/.env.local` (`AUTH_SETUP_TOKEN`); later sign-ups are open there, and every mail (sign-in codes, password recovery, signup requests) goes to the Mailpit catcher that `make dev` starts, at <http://localhost:8025>. See [docs/env.md](./env.md#authentication) and [docs/sync.md](./sync.md). AI clients connect to the MCP server `taskies-mcp` described in [docs/mcp.md](./mcp.md), and the in-app AI helper is described in [docs/assistant.md](./assistant.md).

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
| `make test-db` | Tests that need Postgres |
| `make test-bruno` | Bruno API tests |
| `make lint` | rustfmt, Clippy, Rust import paths, Biome, markdownlint |
| `make format` | Auto-fix lint and format |
| `make type-check` | `cargo check` + TypeScript across the workspace |
| `make boundaries` | Enforce crate dependency rules |
| `make check` | format + lint + type-check + test + boundaries |
| `make ci` | Same checks without writes, plus contract drift |
| `make build` | Release binaries + production web bundle |
| `make clean` | Wipe build output, dependencies, and the database volume |

After `make update` or `make update-latest`, run `make check` to catch breaking changes.

## Package Map

| Path | Package | Responsibility |
| --- | --- | --- |
| `apps/api` | `taskies-api` | axum HTTP adapter; composition root, OpenAPI routes, server and Lambda entrypoints |
| `apps/dap` | `@taskies/dap` | Tauri 2 shell for Linux, Windows, and macOS (`.deb` and AppImage): the web UI with the shared SQLite store, and a tray. See [apps/dap/README.md](../apps/dap/README.md) |
| `apps/apk` | `@taskies/apk` | Tauri 2 shell for Android: widgets, alarms, scheduled reminders. See [apps/apk/README.md](../apps/apk/README.md) |
| `apps/ios` | `@taskies/ios` | Tauri 2 shell for iOS (compile check in CI). See [apps/ios/README.md](../apps/ios/README.md) |
| `apps/web` | `@taskies/web` | Rsbuild + React Router SPA: the Taskies UI for the browser and for every Tauri app |
| `packages/domain` | `taskies-domain` | Shared task rules (tasks, projects, and later recurrence, filters, defaults): pure Rust, no IO, also builds for WebAssembly |
| `packages/wasm` | `taskies-wasm` + `@taskies/wasm` | wasm-bindgen bindings to the domain, and the typed TypeScript entry point the web app imports |
| `packages/core` | `taskies-core` | Server services, ports, shared errors and types |
| `packages/database` | `taskies-database` | Postgres pool, env, migrations, seed, sqlx repositories |
| `packages/middleware` | `taskies-middleware` | CORS, auth, error handler, request id, request logger |
| `packages/logger` | `taskies-logger` | tracing subscriber (readable locally, JSON elsewhere) |
| `packages/contracts` | `taskies-contracts` + `@taskies/contracts` | Shared DTOs: OpenAPI schemas, TypeScript bindings, Zod schemas |

## Environment Variables

See [docs/env.md](./env.md) for the full reference. `make setup` copies `apps/api/.env.sample` to `apps/api/.env.local` and `apps/web/.env.example` to `apps/web/.env.local`.

## Claude Code

See [CLAUDE.md](../CLAUDE.md). Rules in `.claude/rules/*.md` apply by path, and skills in `.claude/skills/` run on demand.
