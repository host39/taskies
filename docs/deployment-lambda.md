# AWS Lambda Deployment (Optional)

This template ships an optional Lambda entrypoint for serverless API deployment. The default workflow uses the long-running `server` binary (see [deployment-container.md](./deployment-container.md)).

## When to Use Lambda

| Approach | Use when |
| --- | --- |
| **`server`** (default) | Local dev, containers, VMs, always-on hosting |
| **`lambda`** | AWS Lambda + API Gateway, pay-per-request, no server management |

If you will never deploy to Lambda, delete `apps/api/src/bin/lambda.rs`, the `lambda` feature, the `[[bin]] lambda` entry, and the `lambda_http` dependency in `apps/api/Cargo.toml`, and remove this document.

## Handler

[`apps/api/src/bin/lambda.rs`](../apps/api/src/bin/lambda.rs) builds the same app as the server through `ApiContext::create()` once per cold start; warm invocations reuse the app and the connection pool.

Build it with [cargo-lambda](https://www.cargo-lambda.info/):

```bash
cargo lambda build -p taskies-api --bin lambda --features lambda --release --arm64
```

The artifact lands in `target/lambda/lambda/bootstrap`. Use the `provided.al2023` runtime.

## Environment Variables

Use the same variables as the local API. See [env.md](./env.md).

| Variable | Lambda note |
| --- | --- |
| `ENVIRONMENT=production` | Turns database SSL on |
| `DB_*` | Point at your RDS / Aurora / external Postgres; set `DB_SSL_ROOT_CERT` to the provider's CA bundle when it is not in the Mozilla roots |
| `LOG_LEVEL` | Use `info` or `warn` in production; logs are JSON |
| `ATTACHMENTS_STORAGE=s3`, `S3_*` | Lambda has no lasting disk, so attachment files need a bucket ([env.md](./env.md#attachments)). Use an IAM user's access keys for the bucket: the role's session credentials are not read yet. The hourly cleanup runs only in the `server` binary, so files of deleted attachments stay in the bucket; an S3 lifecycle rule cannot tell them apart, so run a `server` now and then or accept the leftovers |
| `BACKUP_KEY`, `BACKUP_STORAGE=s3`, `BACKUP_S3_BUCKET` | Server backups need a bucket of their own ([env.md](./env.md#backups)). "Back up now" and restores work on Lambda; scheduled backups and the cleanup of deleted backups run only in the `server` binary's timer |
| `AUTH_METHODS` with `email` | The mail goes out after `POST /api/auth/email/start` has answered, and Lambda may freeze the instance before it is sent; prefer the `server` binary for email sign-in. Codes and links work across instances when every instance has the same `AUTH_EMAIL_SECRET`. An OpenID Connect ID token is refused a second time on every instance |

Inject `S3_SECRET_ACCESS_KEY`, `AUTH_SMTP_URL`, `AUTH_EMAIL_SECRET`, and `AUTH_OPAQUE_SETUP` (required with password sign-in, [env.md](./env.md#passwords)) the same way as `DB_PASSWORD`.

Inject `DB_PASSWORD` from Secrets Manager or SSM through your deploy tooling; the template does not read AWS secret stores itself.

## Connection Pooling

A warm Lambda container reuses the pool created in `ApiContext::create()` (`DB_POOL_MAX` is 4).

- Use **RDS Proxy** between Lambda and Postgres for connection multiplexing.
- Keep the pool small when connecting directly without a proxy.

## Migrations

Run the `migrate` binary as a separate step before deploying new code (a CI job with network access to the database, a one-off container task, or a small Lambda that wraps `taskies_database::operations::migrate::run`). See [ADR-002](./adr/002-database-migrations-and-seed.md).

## API Gateway

Expose the function through an HTTP API or REST API:

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness probe |
| `GET /health/ready` | Readiness probe (checks Postgres) |

Map stage paths to the integration. No path prefix is required unless API Gateway adds one.
