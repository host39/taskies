# CLAUDE.md

Taskies: a self-hosted todo list application for the web, desktop and mobile. Rust (axum) API + Rsbuild/React web on clean/DDD layering, started from the RustInit template. Task rules live once in `packages/domain` (pure Rust) and reach the web app as WebAssembly; desktop and mobile are Tauri 2 shells around the web app ([ADR 005](./docs/adr/005-cross-platform-stack.md)). The roadmap is the [GitHub issues](https://github.com/host39/taskies/issues).

## Commands

Run these yourself from the repo root to verify work:

| Command | Checks |
| --- | --- |
| `make lint` | rustfmt, Clippy (`-D warnings`), Rust import paths, third-party hosts (`pnpm egress`), Biome, markdownlint |
| `make type-check` | `cargo check` (all targets, all features) + `tsc` |
| `make test` | `cargo test --workspace` + TypeScript tests |
| `make boundaries` | Crate dependency rules in `boundaries.config.mjs` |
| `make contracts` | Regenerates `packages/contracts/ts/generated/` and `packages/wasm/ts/generated/` after contract or domain type changes |
| `make wasm` | Rebuilds the domain to WebAssembly (`packages/wasm/pkg`); `make test` and `make type-check` run it first |
| `make tools` | Installs the wasm32 target and the `wasm-bindgen` CLI matching the pinned crate |
| `make native-check` | rustfmt, Clippy, tests of the Tauri apps and `packages/native` (needs WebKitGTK; `apps/dap/README.md`) |
| `make native` | Builds the Linux `.deb` and AppImage |
| `make check` | format + lint + type-check + test + boundaries |
| `make test-db` | Tests marked `#[ignore]` that need Postgres |
| `make test-webdav` | Live WebDAV tests (`WEBDAV_TEST_*`; `scripts/webdav-server.sh` starts WsgiDAV) |
| `make test-etesync` | Live EteSync tests (`ETESYNC_TEST_URL`, an Etebase server with open signup such as `etesync/test-server`) |
| `make test-bruno` | Bruno API tests (needs Postgres; starts the API when it is not running) |

Run `make check` before considering work done. If a check needs infrastructure that is not running (Postgres for `test-db` / `test-bruno`), say so instead of skipping it silently.

**User-only** (these start Docker, change the database, or delete data): give the user the command instead of running it.

| Command | Purpose |
| --- | --- |
| `make setup` | Install, copy env, start Postgres, migrate, seed |
| `make dev` / `make dev-api` | Start Postgres and run the apps |
| `make migrate` | Apply migrations + readonly role grants |
| `make seed` | Apply local SQL seed (`packages/database/seed/local/`) |
| `make clean` | Remove build output, dependencies, and the database volume |

After bumping `@biomejs/biome` in the catalog, run `pnpm biome migrate --write` if Biome reports deprecated configuration fields. Keep the local `$schema` path (`node_modules/@biomejs/biome/configuration_schema.json`) in `biome.json` files.

## Package Map

| Path | Role |
| --- | --- |
| `apps/api` | axum HTTP adapter: composition root (`helpers/bootstrap.rs`), OpenAPI routes, `server` and `lambda` binaries |
| `apps/mcp` | `taskies-mcp`: the MCP server, an app of its own and a sync client of the API (`docs/mcp.md`); stdio on the device (unlocks the rsauth vault, runs `taskies-tools` on decrypted records) and HTTP hosted beside the API |
| `apps/dap` | Tauri 2 shell for Linux, Windows, macOS (`apps/dap/README.md`): the web build in a web view, tray, autostart, notifications, local MCP server |
| `apps/apk` | Tauri 2 shell for Android (`apps/apk/README.md`): widgets, alarms, the Android project in `gen/android` |
| `apps/ios` | Tauri 2 shell for iOS (`apps/ios/README.md`): builds only on macOS; CI checks that it compiles |
| `apps/web` | Rsbuild + React Router SPA: the Taskies UI for the browser and every Tauri app |
| `packages/native` | Shared Rust for the Tauri shells (`packages/native/README.md`): SQLite store, store commands, app setup; root of the shells' own Cargo workspace, checked with `make native-check` |
| `packages/domain` | Shared task rules (`Task`, `Project`, commands, later recurrence, filters, defaults): pure Rust, no IO, builds for wasm32 |
| `packages/wasm` | wasm-bindgen bindings to the domain + `@taskies/wasm` (typed wrapper in `ts/index.ts`, generated types in `ts/generated/`) |
| `packages/backup` | Backup format (`docs/backup.md`): ZIP + readable JSON, age encryption, import planning; bytes in, bytes out, builds for wasm32 |
| `packages/caldav` | CalDAV sync without the network (`docs/sync.md`): iCalendar parse and print, `Task` to `VTODO` mapping, WebDAV bodies and multistatus parsing, sync plans; builds for wasm32 |
| `packages/webdav` | WebDAV folder sync without the network (`docs/sync.md`): one JSON file per record, folder layout, record checks, sync plans; uses the WebDAV pieces of `packages/caldav`; builds for wasm32 |
| `packages/etesync` | EteSync without the network (`docs/sync.md`, "EteSync"): the Etebase protocol on RustCrypto (keys, encryption, MessagePack bodies), randomness passed in; builds for wasm32 |
| `packages/wasm/etesync` | Bindings to EteSync, a separate module loaded on demand: `@taskies/wasm/etesync` (`ts/etesync.ts`) |
| `packages/wasm/webdav` | Bindings to WebDAV folder sync, a separate module loaded on demand: `@taskies/wasm/webdav` (`ts/webdav.ts`) |
| `packages/wasm/caldav` | Bindings to CalDAV sync, a separate module loaded on demand: `@taskies/wasm/caldav` (`ts/caldav.ts`) |
| `packages/wasm/backup` | Bindings to the backup format, a separate module loaded on demand: `@taskies/wasm/backup` (`ts/backup.ts`) |
| `packages/crypto` | End-to-end encryption (`docs/e2ee.md`): record envelopes, encrypted files, the sealed "off" keyring on RustCrypto (keys live in the rsauth vault); randomness passed in, no IO, builds for wasm32 |
| `packages/wasm/crypto` | Bindings to end-to-end encryption, a separate module loaded on demand: `@taskies/wasm/crypto` (`ts/crypto.ts`) |
| `packages/tools` | MCP tools and their JSON-RPC messages (`docs/mcp.md`): records in, writes out, no IO, builds for wasm32; `taskies-mcp`, the desktop MCP server and the AI helper run it on local records (`packages/wasm/tools`) |
| `packages/core` | Server services, repository traits (ports), `DomainError` |
| `packages/database` | Postgres pool, env parsing, sqlx migrations, seed, repository implementations, `migrate` and `seed` binaries |
| `packages/contracts` | Shared DTOs: Rust structs (source of truth, OpenAPI schemas) + generated TS types + Zod schemas |
| `packages/middleware` | CORS, auth guard, error handler, request id, request logger, `JsonBody` extractor |
| `packages/logger` | tracing subscriber setup |

## Non-Negotiables

- Task rules (validation, recurrence, filters, defaults) live in `taskies-domain` and nowhere else: the web app calls them through `@taskies/wasm`, never reimplements them in TypeScript. `taskies-domain` does no IO and takes the clock and ids as arguments (`make boundaries`).
- The client pulls all of an account's data and keeps it locally; lists, search, filters, sorting, and paging run on the device. The API syncs records and never pages, searches, or filters for the apps ([#64](https://github.com/host39/taskies/issues/64)). MCP is its own app (`apps/mcp`) that talks to the API as a sync client, never to the database or `taskies-core`.
- Server services live in `taskies-core`; sqlx adapters in `taskies-database`. No domain logic in repositories or handlers.
- `taskies-core` must not depend on `axum`, `sqlx`, `utoipa`, contracts, database, middleware, logger, or apps (`make boundaries`).
- Services fail with `DomainError` variants carrying human-readable messages; HTTP mapping lives in `taskies-middleware` (`HttpError`). Infrastructure failures use `DomainError::internal("<dotted.key>", error)`.
- Wire services in the composition root (`ApiContext::create` / `create_app`), store them in `AppState`, and never construct repositories in handlers.
- Contracts are for the API and the web app; core does not depend on contracts. After changing a contract struct, run `make contracts` and update the Zod schema in `packages/contracts/ts/index.ts` (it must `satisfies` the generated type).
- `apps/web` imports `@taskies/contracts` (API) and `@taskies/wasm` (domain), and talks to the API over HTTP. After changing a domain type, run `make contracts`; after changing domain code, `make wasm`.
- The apps talk only to the servers a person connects: no web fonts, CDNs, analytics, tracking, crash reporting, or update checks ([privacy.md](./docs/privacy.md), rule `no-third-party-requests`; `pnpm egress` in `make lint`).
- Recurring tasks: completing one moves the same task to its next date; it is never deleted, copied, or shown crossed out.
- Server backups write only to the folder the operator gives (`BACKUP_DIR`), encrypted to the operator's age key ([env.md](./docs/env.md), [backup.md](./docs/backup.md)); never add S3 or another remote target for them.
- Sign-in, sessions, the key vault, and second factors come from [RSAuth](https://github.com/host39/rsauth), pinned to one commit (`/repin-rsauth`). Password sign-in is OPAQUE only; a method RSAuth lacks belongs in RSAuth, not here.
- Desktop is one app folder, `apps/dap`, for every desktop OS; an OS that needs different settings gets a `tauri.<os>.conf.json` override beside `tauri.conf.json` (Tauri's convention), never a folder of its own.
- No backward compatibility until after the first release past `1.0.0`: no shims, aliases, old-format readers, or migrations kept for old data (`owner-workflow` rule).
- The app is "a self-hosted todo list application"; never name competing products in the app, README, or docs.
- Log with `tracing` macros and dotted keys; no `println!` / `eprintln!` / `dbg!` (Clippy denies them) and no `console.*` outside `apps/web/src/logging.ts` (Biome denies it).
- TypeScript uses alias imports only (no `./` or `../`); Rust uses `crate::` paths (no `super::` outside test modules).
- Committed migrations are immutable and only the developer applies migrations (see `no-migration-edits`).
- Dev uses `apps/api/.env.local` (API port **3000**); the web dev server runs on **4000**.

## Where to Look

- Architecture and domain workflow: [docs/adr/001-domain-driven-design.md](./docs/adr/001-domain-driven-design.md)
- Rust stack decisions: [docs/adr/003-rust-backend-stack.md](./docs/adr/003-rust-backend-stack.md)
- Contracts and TypeScript bindings: [docs/adr/004-contracts-and-type-sharing.md](./docs/adr/004-contracts-and-type-sharing.md)
- Migrations and seed: [docs/adr/002-database-migrations-and-seed.md](./docs/adr/002-database-migrations-and-seed.md)
- Environment variables: [docs/env.md](./docs/env.md)
- Reminders and notifications: [docs/reminders.md](./docs/reminders.md)
- Android home screen widgets: [docs/widgets.md](./docs/widgets.md)
- Who the apps talk to: [docs/privacy.md](./docs/privacy.md)
- AI helper (providers, tool loop, confirmations): [docs/assistant.md](./docs/assistant.md)
- Dependency boundaries: [boundaries.config.mjs](./boundaries.config.mjs)

## Claude Code

| Kind | Location |
| --- | --- |
| Rules | `.claude/rules/*.md`, loaded by path |
| Skills | `.claude/skills/`: `/solve-issue`, `/sandbox-setup`, `/repin-rsauth`, `/add-domain`, `/architecture`, `/api-response-patterns`, `/bruno-tests`, `/dotted-error-messages`, `/undraw-illustrations`, `/agent-workflows`, `/feature-conductor`, `/version-bump` |
| Hooks | `.claude/hooks/deny-migration-edits.py`, wired in `.claude/settings.json` |
| Permissions | `.claude/settings.json`: checks pre-allowed; infrastructure and database commands ask first |

Agents other than Claude Code start at [AGENTS.md](./AGENTS.md), which points here. Read the `owner-workflow` rule first: it holds the owner's standing rules for issues, pull requests, merging, compatibility, and writing. Use `/solve-issue` for every issue, `/sandbox-setup` on a fresh machine, and `/repin-rsauth` to move the RSAuth pin. Use skills when adding domains, API routes, Bruno tests, or reviewing layer boundaries. Use `/agent-workflows` whenever you plan or run multiple agents, reviews, or CI jobs: it holds the owner's standing limits (2 agents at a time, risk-based reviews, model tiers, smallest CI runners). Use `/feature-conductor` whenever you plan or build a feature that spans several files or steps: the main session conducts, keeps the plan, interfaces, and high-risk code, and routes every other task to the cheapest model tier that holds the quality bar (Rust compile and lint fix loops go to Haiku). Dotted keys are for logs and infrastructure errors only; client-facing `DomainError` messages stay human-readable.

## Project Rules

| Rule | Topic |
| --- | --- |
| `owner-workflow` | Always loaded: issues as the tracker, one issue per pull request, merge when green, no backward compatibility before 1.0, no em-dashes, public repository |
| `import-paths` | TypeScript alias imports; no `./` or `../` |
| `rust-imports` | `crate::` paths; no `super::` outside test modules |
| `naming` | Short names; no `From` / `Of` connectors in function names |
| `no-migration-edits` | Committed migrations are read-only; developer applies migrations |
| `postgres-column-alignment` | Column order in `CREATE TABLE` for row alignment |
| `structured-logging` | Dotted keys for tracing logs and infrastructure errors |
| `markdown-title-case` | Title case for Markdown headings |
| `markdown-tables` | Compact Markdown tables: `\| --- \|` separators, no column padding |
| `document-titles` | `Taskies \| <Action>` via `PageTitle` |
| `shared-css-styles` | Shared Tailwind classes in `main.css`, not TS exports |
| `parallel-db-reads` | Parallel SELECTs outside transactions, bounded by the pool |
| `no-third-party-requests` | Clients and API talk only to servers a person or operator connects; no CDNs, fonts, analytics, tracking |
| `model-routing` | Free fixes first, the Rust compile and lint loop on a small model, Cargo habits that avoid rebuilds |
