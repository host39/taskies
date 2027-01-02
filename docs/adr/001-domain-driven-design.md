# ADR-001: Domain-Driven Design and Clean Architecture

## Status

Accepted

## Context

Taskies has a React application for web, desktop and Android, plus the API that synchronizes records and serves shared account operations.

Business logic stays independent of web frameworks and persistence. Adapters depend on the domain. The shared task rules in `packages/domain` run natively in Rust consumers and through WebAssembly in the React app.

## Decision

We use the following layers and dependency direction:

```mermaid
flowchart TB
  subgraph apps [Apps - adapters]
    Web["apps/web (Rsbuild SPA)"]
    API["apps/api (axum)"]
  end

  subgraph packages [Packages]
    Contracts["packages/contracts - DTOs, OpenAPI, TS bindings"]
    Core["packages/core - entities / services / ports"]
    Domain["packages/domain - shared task rules"]
    Wasm["packages/wasm - browser bindings"]
    DB["packages/database - sqlx repositories"]
    MW["packages/middleware"]
    Log["packages/logger"]
  end

  Web -->|HTTP| API
  Web -->|@taskies/contracts| Contracts
  Web --> Wasm
  Wasm --> Domain
  Core --> Domain
  API --> Contracts
  API --> Core
  API --> DB
  API --> MW
  API --> Log
  MW --> Core
  MW --> Contracts
  DB --> Core
  DB --> Log
  Log --> Core
```

- **`packages/domain`** owns task validation, recurrence, filters and defaults.
- **`packages/core`** implements server use cases and declares repository ports. Entities enforce server-side invariants. Neither package depends on the HTTP framework or the database.
- **`packages/database`**: infrastructure. Implements the repository traits with sqlx, owns migrations, seed, and the readonly role.
- **`packages/contracts`**: transport DTOs shared by the API (serialization, OpenAPI) and the web app (generated TypeScript types plus Zod schemas). See [ADR-004](./004-contracts-and-type-sharing.md).
- **`packages/middleware`, `packages/logger`**: cross-cutting adapters that depend on core's ports and types.
- **`apps/api`**: HTTP adapter. The composition root wires dependencies; routes map requests to services; middleware translates domain errors to HTTP responses.
- **`apps/web`** uses API contracts and the shared task rules through `@taskies/wasm`. It talks to the server over HTTP.

The rules are enforced by Cargo (a crate only sees what its `Cargo.toml` lists) and by `pnpm boundaries`, which checks that those lists never cross a forbidden edge.

### Sync as an Example

1. Shared record validation lives under [`packages/domain/src/sync`](../../packages/domain/src/sync).
2. Server record versions and decisions live in [`record.rs`](../../packages/core/src/domains/sync/entities/record.rs). [`record_repository.rs`](../../packages/core/src/domains/sync/repositories/record_repository.rs) defines persistence ports, and [`sync_service.rs`](../../packages/core/src/domains/sync/services/sync_service.rs) coordinates the exchange.
3. [`sqlx_record_repository.rs`](../../packages/database/src/repositories/records/sqlx_record_repository.rs) implements the ports. The API connects the service and repository in [`bootstrap.rs`](../../apps/api/src/helpers/bootstrap.rs).
4. [`packages/contracts/src/sync.rs`](../../packages/contracts/src/sync.rs) defines wire contracts. The [sync route](../../apps/api/src/routes/sync.rs) maps them to service calls through the [API router](../../apps/api/src/routes/mod.rs).
5. [`apps/web/src/sync/taskies.ts`](../../apps/web/src/sync/taskies.ts) exchanges the records. The app applies filters and view rules to its local copy.

The [add-domain skill](../../.claude/skills/add-domain/SKILL.md) covers creating a new domain and verifying each layer.

## Consequences

### Positive

- Shared task behavior across the API and installed or browser apps.
- Business logic is unit-testable without a database or HTTP server.
- Swapping infrastructure (a different database driver or auth provider) is localized to adapter crates.

### Negative

- More crates, files, and indirection up front for small features.
- Async repository traits need `async_trait` (boxed futures) to be used behind `Arc<dyn Trait>`.

### Neutral

- API shapes are defined separately from domain entities and mapped at the boundary.

## References

- [ADR-003: Rust Backend Stack](./003-rust-backend-stack.md)
- [ADR-004: Contracts and Type Sharing](./004-contracts-and-type-sharing.md)
- [Cargo workspaces](https://doc.rust-lang.org/cargo/reference/workspaces.html)
- [pnpm workspaces](https://pnpm.io/workspaces)
