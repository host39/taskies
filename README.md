<!-- markdownlint-disable MD033 MD041 -->

<div align="center">

# Taskies

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo/lockup-dark.svg" />
  <img src="docs/brand/logo/lockup.svg" alt="taskies." width="360" />
</picture>

[![Rust](https://img.shields.io/badge/Rust-2024-000000?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![axum](https://img.shields.io/badge/axum-0.8-6E4A7E)](https://github.com/tokio-rs/axum)
[![sqlx](https://img.shields.io/badge/sqlx-Postgres-336791?logo=postgresql&logoColor=white)](https://github.com/launchbadge/sqlx)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-10-f69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Biome](https://img.shields.io/badge/Biome-2.5-60A5FA?logo=biome&logoColor=white)](https://biomejs.dev/)
[![Docker](https://img.shields.io/badge/Docker-Postgres-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-lightgrey)](./LICENSE.md)

</div>

Taskies is a task manager in the spirit of [Todoist](https://todoist.com) and [Tasks.org](https://tasks.org) that runs in the browser, on Linux, and on Android and iOS (Windows and macOS builds are planned). It works fully offline with no account, and can sync through its own self-hosted server or any CalDAV server.

The task rules live once in Rust (`packages/domain`): the web app runs them as WebAssembly, and the desktop and mobile apps (Tauri 2 around the same React UI) and the server run them natively. The roadmap is in [TASKS.md](./TASKS.md), and the stack is recorded in [ADR 005](./docs/adr/005-cross-platform-stack.md).

---

## Prerequisites

- Rust stable (see `rust-toolchain.toml`; rustup installs it on first build), plus the `wasm32-unknown-unknown` target and the matching `wasm-bindgen` CLI: `make tools` installs both
- Node.js 22 (see `.nvmrc`) and pnpm 10
- Docker (for the local Postgres database)
- Make (optional, recommended)
- Optional: [`watchexec`](https://github.com/watchexec/watchexec) (`cargo install --locked watchexec-cli`) to restart the API on change

---

## Quick Start

```bash
make setup          # install, copy .env.local files, start Postgres, migrate + seed
make dev            # Postgres, API on :3000 + web on :4000
```

Open <http://localhost:4000>; the home page calls the API's `/health` endpoint and shows its status. The OpenAPI document is at <http://localhost:3000/doc>.

The API signs in with [rsauth](https://github.com/host39/rsauth): passwords, OpenID Connect (Authelia), and email codes and links, as `AUTH_METHODS` picks. Locally, the first account registers with the setup token from `apps/api/.env.local` (`AUTH_SETUP_TOKEN`); later sign-ups are open there, and email sign-in logs that a mail was sent instead of sending it (`SMTP_LOG_MESSAGES=true` also logs the code). See [docs/env.md](./docs/env.md#authentication) and [docs/sync.md](./docs/sync.md). AI clients connect to the MCP endpoint described in [docs/mcp.md](./docs/mcp.md), and the in-app AI helper is described in [docs/assistant.md](./docs/assistant.md).

For a single app:

```bash
make dev-api        # starts Postgres, API only on :3000
make dev-web        # web only on :4000
```

---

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

---

## Package Map

| Path | Package | Responsibility |
| --- | --- | --- |
| `apps/api` | `taskies-api` | axum HTTP adapter; composition root, OpenAPI routes, server and Lambda entrypoints |
| `apps/native` | `@taskies/native` | Tauri 2 desktop app (Linux `.deb` and AppImage; mobile later): the web UI with a SQLite store and a tray. See [apps/native/README.md](./apps/native/README.md) |
| `apps/web` | `@taskies/web` | Rsbuild + React Router SPA: the Taskies UI for the browser and for every Tauri app |
| `packages/domain` | `taskies-domain` | Shared task rules (tasks, projects, and later recurrence, filters, defaults): pure Rust, no IO, also builds for WebAssembly |
| `packages/wasm` | `taskies-wasm` + `@taskies/wasm` | wasm-bindgen bindings to the domain, and the typed TypeScript entry point the web app imports |
| `packages/core` | `taskies-core` | Server services, ports, shared errors and types |
| `packages/database` | `taskies-database` | Postgres pool, env, migrations, seed, sqlx repositories |
| `packages/middleware` | `taskies-middleware` | CORS, auth, error handler, request id, request logger |
| `packages/logger` | `taskies-logger` | tracing subscriber (readable locally, JSON elsewhere) |
| `packages/contracts` | `taskies-contracts` + `@taskies/contracts` | Shared DTOs: OpenAPI schemas, TypeScript bindings, Zod schemas |

---

## Environment Variables

See [docs/env.md](./docs/env.md) for the full reference. `make setup` copies `apps/api/.env.sample` to `apps/api/.env.local` and `apps/web/.env.example` to `apps/web/.env.local`.

---

## Documentation

- **Architecture**: [docs/adr/001-domain-driven-design.md](./docs/adr/001-domain-driven-design.md) (layering, dependency rules, adding a domain end to end)
- **Rust backend stack**: [docs/adr/003-rust-backend-stack.md](./docs/adr/003-rust-backend-stack.md)
- **Contracts shared with the web app**: [docs/adr/004-contracts-and-type-sharing.md](./docs/adr/004-contracts-and-type-sharing.md)
- **Migrations and seed**: [docs/adr/002-database-migrations-and-seed.md](./docs/adr/002-database-migrations-and-seed.md)
- **Environment variables**: [docs/env.md](./docs/env.md)
- **OpenAPI / Swagger**: [docs/openapi.md](./docs/openapi.md)
- **Deployment**: [container](./docs/deployment-container.md) or [AWS Lambda](./docs/deployment-lambda.md)
- **Claude Code**: [CLAUDE.md](./CLAUDE.md)
  - **Rules** (auto-applied by path): `.claude/rules/*.md`
  - **Skills** (on demand): `/add-domain`, `/architecture`, `/api-response-patterns`, `/bruno-tests`, `/dotted-error-messages`, `/undraw-illustrations` in `.claude/skills/`

---

## License

[PolyForm Noncommercial License 1.0.0](./LICENSE.md). Noncommercial use, changes, and redistribution are allowed as long as the license terms and the `Required Notice` line travel with the code. Commercial use needs a separate license from the copyright holder.
