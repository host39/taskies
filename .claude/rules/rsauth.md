---
paths:
  - "apps/api/src/routes/mod.rs"
  - "apps/api/src/routes/signin.rs"
  - "apps/api/src/routes/passkey.rs"
  - "apps/api/src/routes/accounts.rs"
  - "apps/api/src/routes/vault.rs"
  - "apps/api/src/routes/rekey.rs"
  - "apps/api/src/helpers/bootstrap.rs"
  - "packages/middleware/src/auth.rs"
  - "**/*auth*"
  - "**/*session*"
  - "**/*password*"
---

# RSAuth Integration

Sign-in, sessions, passwords, second factors, roles and the key vault come from [RSAuth](https://github.com/atb00ker/rsauth). Never write authentication code from scratch. Follow [DotMCP security](https://github.com/atb00ker/dotmcp/blob/main/development/rules/SECURITY.md) and the [RSAuth integration guide](https://github.com/atb00ker/rsauth/blob/main/docs/integration.md).

The composition root (`apps/api/src/helpers/bootstrap.rs`) builds `RsAuth`. `apps/api/src/routes/mod.rs` mounts its router under `/api/auth` and `/api/admin` and puts `/api/v1` behind its guard. Handlers read the caller through `taskies_middleware::Caller`. Keep RSAuth types out of `packages/core`, and reference `auth.users (id)` for account relationships.
