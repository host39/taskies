# ADR-003: Rust Backend Stack

## Status

Accepted

## Context

The Taskies API synchronizes records and serves account operations. It runs with PostgreSQL and can run beside the static web UI in the same container. The dependency boundaries in [ADR-001](./001-domain-driven-design.md) keep task rules usable in both browser WebAssembly and server Rust.

## Decision

| Concern | Taskies |
| --- | --- |
| HTTP framework | axum on Tokio, with the shared HTTP listener in `packages/http` |
| Middleware | axum middleware, RSAuth’s caller guard, and `tower-http` CORS |
| OpenAPI | `utoipa` and `utoipa-axum`, with vendored Swagger UI served only in `local` when docs are enabled |
| Database | PostgreSQL through sqlx runtime-checked queries and embedded migrations |
| Logging | `tracing` and `tracing-subscriber`, with readable local logs and JSON in deployed environments |
| Errors | `DomainError` mapped to HTTP by `HttpError` |
| Config | Taskies environment validation and RSAuth configuration |
| Contracts | Rust DTOs, generated TypeScript bindings and Zod schemas that satisfy those bindings ([ADR-004](./004-contracts-and-type-sharing.md)) |
| Tests | `cargo test`, browser and fixture-backed tests, and Bruno HTTP smoke tests |
| Lint and format | rustfmt, Clippy, Biome, and markdownlint |
| Boundaries | `boundaries.config.mjs` checked against `cargo metadata` |

Further choices:

- **Runtime-checked queries** (`sqlx::query_as`) rather than compile-time macros, so builds and CI never need a live database or an offline query cache.
- The server [prepares the PostgreSQL schema](./002-database-migrations-and-seed.md) before binding the HTTP port. If PostgreSQL later goes down, `/health/ready` reports the outage.
- The [container](../deployment-container.md) runs a statically linked API and serves the production web bundle as a non-root user in `scratch`. The same image supplies the hosted MCP executable. A reverse proxy terminates TLS and forwards HTTP on a private network.
- **Request context** (request id) uses a Tokio task-local, the counterpart of `AsyncLocalStorage`, so error bodies and log lines carry the id without threading it through handlers.
- **Workspace lints** forbid `unsafe` and deny `println!`, `eprintln!`, and `dbg!` so all output goes through the logger.

## Consequences

### Positive

- The same Rust task rules run in the API and the browser build.
- One server binary handles both HTTP and manual migrations.

### Negative

- Two toolchains (Cargo and pnpm) to install and keep updated.
- Longer cold builds than a TypeScript project; incremental builds and `cargo check` stay fast.

### Neutral

- The web app has a separate Node and pnpm toolchain.

## Alternatives Considered

| Alternative | Why rejected |
| --- | --- |
| actix-web | Mature, but its own actor-based ecosystem; axum composes with `tower` middleware used across Tokio projects |
| Diesel | See [ADR-002](./002-database-migrations-and-seed.md) |
| Swagger UI from a CDN | A third-party request from the docs page; `utoipa-swagger-ui` with `vendored` embeds the assets and downloads nothing during the build |
| Compile-time checked sqlx macros | Need `DATABASE_URL` or a committed `.sqlx` cache for every build |

## References

- [ADR-001: Domain-Driven Design](./001-domain-driven-design.md)
- [axum](https://docs.rs/axum), [sqlx](https://docs.rs/sqlx), [utoipa](https://docs.rs/utoipa), [tracing](https://docs.rs/tracing)
