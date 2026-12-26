# CLAUDE.md

Before starting a substantial task, check the current [DotMCP development working agreement](https://github.com/atb00ker/dotmcp/blob/main/development/CLAUDE.md) and its linked rules and skills on the default branch. Follow the guidance relevant to the task alongside the user’s latest instructions and this repository’s instructions. If DotMCP is unavailable, use the owner’s reviewed brief and local guidance, and report the access limitation.

Start with the [DotMCP development working agreement](https://github.com/atb00ker/dotmcp/blob/main/development/CLAUDE.md). Follow its links for the current task, including planning, review and shipping. This file maps those steps to the workspace. When private DotMCP access is unavailable, use the owner's reviewed brief and the repository's own instructions.

Taskies: a self-hosted todo list application for the web, desktop and mobile. Rust (axum) API + Rsbuild/React web on clean/DDD layering, started from the RustInit template. Task rules live once in `packages/domain` (pure Rust) and reach the web app as WebAssembly; desktop and mobile are Tauri 2 shells around the web app ([ADR 005](./docs/adr/005-cross-platform-stack.md)). The roadmap is the [GitHub issues](https://github.com/host39/taskies/issues).

## Workspace

| Area | Local guidance |
| --- | --- |
| Layers and dependencies | [Architecture](.claude/skills/architecture/SKILL.md), [ADR-001](docs/adr/001-domain-driven-design.md), [ADR-003](docs/adr/003-rust-backend-stack.md) and [boundary checks](boundaries.config.mjs) |
| Domain features | [Add a domain](.claude/skills/add-domain/SKILL.md) in `packages/core`, implement ports in `packages/database` and wire services in `apps/api` |
| HTTP and shared types | [API response patterns](.claude/skills/api-response-patterns/SKILL.md), [contract generation](docs/adr/004-contracts-and-type-sharing.md) and [Bruno tests](.claude/skills/bruno-tests/SKILL.md) |
| Authentication | [RSAuth integration](.claude/rules/rsauth.md) and the [Taskies security review](.claude/skills/taskies-security-review/SKILL.md) |
| Database and runtime | [SQLx migrations](.claude/rules/migrations.md), [container deployment](docs/deployment-container.md) and [environment variables](docs/env.md) |
| Logs and errors | [Structured logging](.claude/rules/structured-logging.md) and [error messages](.claude/skills/dotted-error-messages/SKILL.md) |
| Web and assets | [Page titles](.claude/rules/document-titles.md), [shared styles](.claude/rules/shared-css-styles.md), [illustrations](.claude/skills/undraw-illustrations/SKILL.md) and [brand assets](.claude/skills/brand-kit/SKILL.md) |
| Apps and sync | [External records](.claude/rules/external-records.md), [platform stack](docs/adr/005-cross-platform-stack.md), [sync](docs/sync.md), [privacy](docs/privacy.md), [MCP](docs/mcp.md), [plugin for Copilot](docs/copilot.md), [AI helper](docs/assistant.md), [reminders](docs/reminders.md), [widgets](docs/widgets.md) and [quick capture](docs/capture.md) |
| Install and offline use | [Progressive web app](docs/pwa.md): list every path the server answers in `serverPaths` |
| Maintenance | [Version files and migration hook](.claude/skills/version-bump/SKILL.md) and [dependency updates](docs/dependency-updates.md) |

The [package map](docs/dev.md#package-map) describes the checkout. Read applicable [path rules](.claude/rules/) for the files you touch. The API uses port 3000 and the web dev server uses 4000 by default.

## Local Checks

Select checks using [DotMCP's verification guidance](https://github.com/atb00ker/dotmcp/blob/main/development/skills/run-checks/SKILL.md) and the repository's [CI path selection](scripts/ci-scope.sh). Run commands from the workspace root. `make tools` installs the wasm32 target and the `wasm-bindgen` CLI once.

| Change | Commands |
| --- | --- |
| Markdown, rules or skills | `pnpm check:markdown` and `pnpm exec markdownlint ".claude/**/*.md"` for hidden instructions. Verify changed links and examples. |
| Rust | `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`, `bash scripts/lint-rust-imports.sh`, `cargo test --workspace`, `pnpm boundaries`, `pnpm egress` |
| Web | `make wasm`, `pnpm check:all`, `pnpm egress`, `pnpm type-check`, `pnpm test`, `pnpm --filter @taskies/web build` |
| Plugin for Copilot | `RUSTFLAGS='--cfg getrandom_backend="unsupported"' cargo clippy -p taskies-copilot --target wasm32-unknown-unknown -- -D warnings`, `bash scripts/copilot-plugin.sh /tmp/copilot-plugin` |
| Contracts and domain types | `make contracts` regenerates `packages/contracts/ts/generated/` and `packages/wasm/ts/generated/`. Review new files, update the Zod validators and check API and web consumers. |
| Database or API behavior | `bash scripts/with-env.sh apps/api/.env.local cargo test --workspace -- --ignored --skip write_fixture` runs PostgreSQL tests. `bash scripts/test-bruno.sh` runs API tests and can start the server. Verify that both use isolated fixtures first. |
| Sync | `make test-sync` (Postgres and `psql`), `make test-caldav` (`apps/web/tests/support/caldav-servers.sh` starts servers) and `make test-etesync` (an Etebase server with open signup). |
| Tauri apps | `make native-check` (needs WebKitGTK, [apps/dca/README.md](apps/dca/README.md)) |
| Integrated workspace or dependency changes | `make check` formats files, runs lint, type checks, tests and boundaries. CI regenerates TypeScript bindings to check for drift. After a dependency change, `make audit` checks advisories, licenses and sources against [`deny.toml`](deny.toml); the Security workflow runs it too. |

Use `make help` to discover all targets. The Tauri shells use a separate Cargo workspace with platform-specific prerequisites. Consult [platform scope](https://github.com/atb00ker/dotmcp/blob/main/development/rules/PLATFORMS.md) before starting platform work.

After a Biome upgrade, run `pnpm biome migrate --write` if fields are deprecated. Keep the local schema path in `biome.json`.

## Taskies Rules

- Task rules (validation, recurrence, filters, defaults) live in `taskies-domain` and nowhere else: the web app calls them through `@taskies/wasm`, never reimplements them in TypeScript. `taskies-domain` does no IO and takes the clock and ids as arguments (`pnpm boundaries`).
- The client pulls all of an account's data and keeps it locally; lists, search, filters, sorting, and paging run on the device. The API syncs records and never pages, searches, or filters for the apps ([#64](https://github.com/host39/taskies/issues/64)). The MCP tools run in clients of their own (`apps/mcp`, and `apps/copilot` as a plugin), which talk to the API as sync clients through `taskies-client`, never to the database or `taskies-core`.
- Server services live in `taskies-core`; sqlx adapters in `taskies-database`. No domain logic in repositories or handlers.
- `taskies-core` must not depend on `axum`, `sqlx`, `utoipa`, contracts, database, middleware, logger, or apps (`pnpm boundaries`).
- Services fail with `DomainError` variants carrying human-readable messages; HTTP mapping lives in `taskies-middleware` (`HttpError`). Infrastructure failures use `DomainError::internal("<dotted.key>", error)`.
- Wire services in the composition root (`ApiContext::create` / `create_app`), store them in `AppState`, and never construct repositories in handlers.
- Contracts are for the API and the web app; core does not depend on contracts. After changing a contract struct, run `make contracts` and update the Zod schema in `packages/contracts/ts/index.ts` (it must `satisfies` the generated type).
- `apps/web` imports `@taskies/contracts` (API) and `@taskies/wasm` (domain), and talks to the API over HTTP. After changing a domain type, run `make contracts`; after changing domain code, `make wasm`.
- The apps talk only to the servers a person connects: no web fonts, CDNs, analytics, tracking, crash reporting, or update checks ([privacy.md](./docs/privacy.md), rule `no-third-party-requests`; `pnpm egress` in `make check`).
- Recurring tasks: completing one moves the same task to its next date; it is never deleted, copied, or shown crossed out.
- Log with `tracing` macros and dotted keys; no `println!` / `eprintln!` / `dbg!` (Clippy denies them) and no `console.*` outside `apps/web/src/logging.ts` (Biome denies it).
- TypeScript uses alias imports only (no `./` or `../`); Rust uses `crate::` paths (no `super::` outside test modules).
- Follow [DotMCP compatibility](https://github.com/atb00ker/dotmcp/blob/main/development/rules/COMPATIBILITY.md) and the [local migration rule](.claude/rules/migrations.md).
- Dev uses `apps/api/.env.local` (API port **3000**); the web dev server runs on **4000**.

## Local Safeguards

- [Claude permissions](.claude/settings.json) govern local commands and direct file access. Keep real environment files and private keys unread by the assistant. Use tracked example files and the documented wrappers for checks that need configured services. `make setup`, `make dev` and `make dev-api` start infrastructure. Setup also migrates and seeds. Starting the server can apply migrations. Keep configured database changes and resets under developer control. `make clean` deletes the database volume.
- Husky runs [staged checks](.husky/pre-commit) and the [push guard](.husky/pre-push). Refresh the cached default after a branch change with `git remote set-head origin --auto`. The [local deletion helper](scripts/delete-merged-branch) requires verified ancestry. Follow [DotMCP shipping](https://github.com/atb00ker/dotmcp/blob/main/development/skills/ship-change/SKILL.md) for rebased changes.
