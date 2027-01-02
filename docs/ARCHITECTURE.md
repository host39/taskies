# Taskies: Architecture

These are engineering choices behind the [idea](./IDEA.md) and [feature specification](./FEATURE.md). The [package map](./dev.md#package-map) lists paths, the [ADRs](./adr) hold decisions in full, and the [boundary rules](../boundaries.config.mjs) enforce dependency direction.

## Priorities

1. **No lost work.** The device's store is the source of truth and sync must preserve local edits.
2. **Works without a server.** The idea makes no backend a prerequisite.
3. **Privacy.** Taskies API account content is sealed. Other sync sources use their own formats and trust models. The apps contact only chosen servers.
4. **One behavior everywhere.** Task rules are written once for every client and the server.

## Constraints

- [Architecture rules](../.claude/skills/code-quality/ARCHITECTURE.md), [platform scope](../.claude/skills/ship-change/PLATFORMS.md) and [privacy](./privacy.md).
- Task rules live only in `taskies-domain`, which does no IO and receives the clock and ids.

## Context

People use the web app, the Linux app (the shell also targets Windows and macOS) or the Android app, alone or with accounts. The apps sync with a Taskies API, CalDAV, EteSync or WebDAV server, and on Android with task lists that DAVx⁵ syncs. Optional [app links](./integrations.md) reach Milestones and Habits APIs. AI clients connect through `taskies-mcp` or the [Copilot plugin](./copilot.md). The API uses Postgres and, as configured, S3, SMTP, an OpenID Connect provider and an AI provider.

## Domain Model

| Record | Rules and ownership |
| --- | --- |
| Project, section | Sections and tasks follow their project. Subprojects follow their top-level project's sync account. Sharing permissions are per list |
| Task | Title, dates, recurrence, labels, reminders, priority, estimate, links and parent. Completing a recurring task moves the same record to its next date |
| Label, filter, view, settings | Follow the home account, or stay on the device |
| Time entry, attachment | Follow their task's account |
| Shared list | A project with members in the roles owner, editor and viewer. Records stay in the owner's account |

The server checks one sync request in one transaction. Conflicts resolve per record, and tombstones keep deletions visible to other devices ([sync rules](./sync.md#post-apiv1sync)).

## Apps and Packages

| App | Purpose and why it is separate | Depends on |
| --- | --- | --- |
| `apps/api` | axum server and composition root. Serves the API and, in the container image, the web bundle | core, database, domain, backup, contracts, middleware, logger, storage, http, RSAuth |
| `apps/web` | React UI used by the browser and every shell | Taskies contracts and Wasm, RSAuth contracts and vault |
| `apps/dca`, `apps/apk` | Tauri shells with platform calls and their own toolchain | native, domain quiet-hours rules on Android |
| `apps/mcp` | MCP server over stdio or HTTP, a sync client of the API | client, tools, http, RSAuth |
| `apps/copilot` | WebAssembly plugin for Copilot's host | client, tools, plugin kit |

| Package | Purpose and why it is separate | Workspace dependencies |
| --- | --- | --- |
| `domain` | Task rules shared by every client and the server | none |
| `backup` | Backup format shared by apps and server | domain |
| `caldav` | CalDAV sync without network, for WebAssembly | domain |
| `etesync` | Etebase protocol without network, for WebAssembly | none |
| `crypto` | Taskies labels on RSAuth's record and file formats | RSAuth |
| `tools` | MCP tools and JSON-RPC messages for hosted or local MCP, the Copilot plugin and the in-app AI helper | domain |
| `client` | API client logic shared by `mcp` and `copilot` | crypto, domain, tools, RSAuth |
| `wasm` (with `backup`, `caldav`, `etesync`, `crypto`, `tools` modules) | Browser bindings, split so modules load on demand | the crate each one binds |
| `core` | Server services and ports | domain, backup, crypto |
| `database` | SQL, migrations, repositories | core, logger, RSAuth |
| `storage` | Attachments on disk or S3, server backups on disk | core |
| `contracts` | API shapes in Rust, TypeScript and Zod | none |
| `middleware` | Error mapping, caller guard and request logs | core, contracts, RSAuth |
| `logger` | Tracing subscriber | core |
| `http` | Server connection limits shared by the API and the MCP HTTP server | none |
| `native` | SQLite store and commands shared by the shells, in their own Cargo workspace | backup, crypto |

## Data

- Browsers keep records in IndexedDB and the shells in SQLite, behind one store interface. An outbox records local writes in the same transaction.
- The server is Postgres only. It stores records as sealed JSON beside readable routing metadata ([server data](./server-data.md)).
- Attachment files go to disk or S3. Server account backups go to disk. Hourly jobs delete attachment files whose record is gone, after a grace period.
- [Retention and recovery](./sync.md#retention-and-recovery) covers each backend, and [backup and restore](./backup.md) the format.

## Interfaces

- JSON under `/api/v1` with shared contracts and envelopes ([contracts](./adr/004-contracts-and-type-sharing.md), [OpenAPI](./openapi.md)).
- RSAuth is mounted at `/api/auth` with password (OPAQUE), OpenID Connect, email and passkey methods, and forward auth for the web ([settings](./env.md#authentication)).
- The [password recovery flow](./env.md#password-recovery) uses RSAuth. [Copilot sign-in](./copilot.md#sign-in) lists the methods the plugin supports and links to the browser sign-in handoff still needed for OpenID Connect and passkeys.
- Sync pushes changes with their base sequence and pulls bounded pages by cursor. The server applies account and list access rules. Task search and view filtering run on the device.
- Taskies devices coordinate optional Milestones and Habits links between separately authenticated APIs. Eligible Milestones writes open and reseal private records on the Taskies server with account authorization. In the app, the assistant applies approved changes on the device and uses a provider relay hosted by the Taskies API. External tool clients use their own connection through MCP or the Copilot host.

## Shared Concerns

- **Security and privacy.** Every Taskies API account has an RSAuth vault ([ADR-006](./adr/006-encrypted-account-storage.md), [encryption](./e2ee.md)). `pnpm egress` guards outbound hosts.
- **Logs and errors.** `tracing` with dotted keys. Services fail with `DomainError`, mapped to HTTP in middleware.
- **Tests.** Rust and TypeScript unit tests, PostgreSQL tests, Bruno API tests, live sync suites and native checks ([development](./dev.md#make-commands)).
- **Performance.** Lists and filters run on the device, and sync pulls are bounded by rows and bytes.
- **Languages and accessibility.** Quick add parses English. [Design](./design.md) sets touch target size and reduced motion.

## Deployment

One scratch container image holds the API, web bundle and `taskies-mcp`, behind an HTTPS reverse proxy with PostgreSQL ([container guide](./deployment-container.md)). Linux packages, Android APKs and the Copilot plugin use the GitHub release workflow. The first signed Android release still requires owner configuration and publication.

## Decisions

Checked against the repository on 2026-12-29. Versions and support status were not checked on the web.

| No. | Choice and reason | Rejected | Record |
| --- | --- | --- | --- |
| 1 | Layered core with ports, so rules stay free of infrastructure | See record | [ADR-001](./adr/001-domain-driven-design.md) |
| 2 | Rust with axum and sqlx on Postgres | See record | [ADR-003](./adr/003-rust-backend-stack.md) |
| 3 | One Rust domain, WebAssembly for one React UI, Tauri shells | Dioxus or Slint, native Kotlin, rules in TypeScript | [ADR-005](./adr/005-cross-platform-stack.md) |
| 4 | One sealed storage format for every Taskies API account, so changing access never converts data | See record | [ADR-006](./adr/006-encrypted-account-storage.md) |
| 5 | MCP as a sync client outside the API, so the server serves no tools | MCP inside the API | [MCP](./mcp.md) |

## Risks

- Installed DAVx⁵ verification covered OpenTasks and jtx Board ([acceptance checks](https://github.com/host39/taskies/issues/4)). The [Windows](https://github.com/host39/taskies/issues/490) and [macOS](https://github.com/host39/taskies/issues/491) release issues track deferred platform checks. Use the [paired API tests](./integrations.md#paired-api-test) to verify external app links against the deployed peers.
- Values crossing the WebAssembly boundary are copied, so bulk filtering of large accounts needs measuring.
- Losing the server key or database loses server-held access, so both need separate backups.
