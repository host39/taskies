// Dependency boundaries between workspace crates, checked by `make boundaries`
// (scripts/boundaries.mjs). Cargo already limits a crate to what its Cargo.toml lists; these
// rules stop the wrong entries from being added there.
//
// `from` is a crate name; `to` lists crates it must not depend on directly (normal or build
// dependencies; dev-dependencies are only compiled for tests and are not checked).

/** @type {{ forbidden: { name: string, severity: "error" | "warn", comment: string, from: string, to: string[] }[] }} */
export default {
  forbidden: [
    {
      name: "core-no-infrastructure",
      severity: "error",
      comment:
        "packages/core must not depend on database, apps, contracts, or HTTP/database/logging implementations",
      from: "taskies-core",
      to: [
        "taskies-api",
        "taskies-contracts",
        "taskies-database",
        "taskies-logger",
        "taskies-middleware",
        "axum",
        "hyper",
        "lambda_http",
        "sqlx",
        "tower",
        "tower-http",
        "tracing-subscriber",
        "utoipa",
      ],
    },
    {
      name: "database-no-apps",
      severity: "error",
      comment: "packages/database must not depend on apps or HTTP crates",
      from: "taskies-database",
      to: ["taskies-api", "taskies-middleware", "axum", "tower-http", "utoipa"],
    },
    {
      name: "middleware-no-database",
      severity: "error",
      comment: "packages/middleware must not depend on packages/database",
      from: "taskies-middleware",
      to: ["taskies-database", "sqlx"],
    },
    {
      name: "logger-no-database",
      severity: "error",
      comment: "packages/logger must not depend on packages/database",
      from: "taskies-logger",
      to: ["taskies-database", "sqlx"],
    },
    {
      name: "contracts-no-infrastructure",
      severity: "error",
      comment: "packages/contracts must stay transport-agnostic (no database, apps, axum, or sqlx)",
      from: "taskies-contracts",
      to: ["taskies-api", "taskies-database", "axum", "sqlx"],
    },
    {
      name: "domain-pure",
      severity: "error",
      comment:
        "packages/domain is shared by every app and the server and builds for WebAssembly: no IO, no HTTP, no database, no other workspace crate",
      from: "taskies-domain",
      to: [
        "taskies-api",
        "taskies-backup",
        "taskies-backup-wasm",
        "taskies-contracts",
        "taskies-core",
        "taskies-database",
        "taskies-logger",
        "taskies-middleware",
        "taskies-wasm",
        "axum",
        "hyper",
        "reqwest",
        "sqlx",
        "tokio",
        "tower",
        "tracing-subscriber",
        "utoipa",
        "wasm-bindgen",
      ],
    },
    {
      name: "backup-pure",
      severity: "error",
      comment:
        "packages/backup is the backup format shared by every app and the server: bytes in, bytes out, no IO, builds for WebAssembly; it may use the domain but no other workspace crate",
      from: "taskies-backup",
      to: [
        "taskies-api",
        "taskies-contracts",
        "taskies-core",
        "taskies-database",
        "taskies-logger",
        "taskies-middleware",
        "taskies-backup-wasm",
        "taskies-wasm",
        "axum",
        "hyper",
        "reqwest",
        "sqlx",
        "tokio",
        "tower",
        "tracing-subscriber",
        "utoipa",
        "wasm-bindgen",
      ],
    },
    {
      name: "wasm-domain-only",
      severity: "error",
      comment:
        "packages/wasm only binds the domain for the browser; the backup format is a separate module (packages/wasm/backup) loaded on demand",
      from: "taskies-wasm",
      to: [
        "taskies-api",
        "taskies-backup",
        "taskies-contracts",
        "taskies-core",
        "taskies-database",
        "taskies-logger",
        "taskies-middleware",
        "sqlx",
        "tokio",
      ],
    },
    {
      name: "backup-wasm-format-only",
      severity: "error",
      comment:
        "packages/wasm/backup only binds the backup format for the browser, as a module of its own",
      from: "taskies-backup-wasm",
      to: [
        "taskies-api",
        "taskies-contracts",
        "taskies-core",
        "taskies-database",
        "taskies-logger",
        "taskies-middleware",
        "taskies-wasm",
        "sqlx",
        "tokio",
      ],
    },
  ],
};
