# Domains

Server domains group their entities, persistence ports and services. Smaller domains use flat modules. Sync has subdirectories for each role.

| Domain | Layout |
| --- | --- |
| Attachments | `blobs.rs` defines storage ports. `service.rs` handles file operations and `cleanup.rs` removes expired blobs. |
| Backups | `entities.rs`, `repository.rs`, `service.rs`, and `jobs.rs` define backup records, persistence ports, and operations. |
| Sharing | `entities.rs`, `repository.rs` and `service.rs` sit alongside the key, limit and record-visibility helpers. |
| Sync | `entities/`, `repositories/`, and `services/` contain record rules, ports and sync behavior. |

## Rules

- Entities and services contain business logic only. They never use `axum`, `sqlx`, or any framework crate.
- Repository traits live here; their `sqlx` implementations live in `taskies-database`.
- Services return `DomainResult<T>` and fail with `DomainError` variants that carry human-readable messages. HTTP mapping lives in `taskies-middleware`.
- Re-export a domain's public API from `packages/core/src/lib.rs`.
- Keep test support separate and follow the repository’s [test layout](../../../../AGENTS.md#test-layout).

See `docs/adr/001-domain-driven-design.md` and the `/add-domain` skill for the full workflow of adding a domain end to end.
