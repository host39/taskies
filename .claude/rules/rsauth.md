---
paths:
  - "apps/api/src/routes/mod.rs"
  - "apps/api/src/config/env_schema.rs"
  - "apps/api/src/helpers/vaults.rs"
  - "apps/api/src/routes/oidc.rs"
  - "apps/api/tests/routes/{accounts,forward,passkey,rekey,signin,vault}.rs"
  - "apps/api/src/helpers/bootstrap.rs"
  - "packages/middleware/src/auth.rs"
  - "**/*auth*"
  - "**/*session*"
  - "**/*password*"
---

# RSAuth Integration

Sign-in, sessions, passwords, second factors, roles and the key vault come from [RSAuth](https://github.com/atb00ker/rsauth). Never write authentication code from scratch. Follow [security checks](../skills/security-check/SKILL.md) and the [RSAuth integration guide](https://github.com/atb00ker/rsauth/blob/main/docs/integration.md).

The composition root (`apps/api/src/helpers/bootstrap.rs`) builds `RsAuth`. `apps/api/src/routes/mod.rs` mounts its router under `/api/auth` and `/api/admin` and puts `/api/v1` behind its guard. Handlers read the caller through `taskies_middleware::Caller`. Keep RSAuth types out of `packages/core`, and reference `auth.users (id)` for account relationships.
