# Environment Variables

`make setup` copies the samples when the targets are missing:

| App | Sample | Target |
| --- | --- | --- |
| API | `apps/api/.env.sample` | `apps/api/.env.local` |
| Web | `apps/web/.env.example` | `apps/web/.env.local` |

Rust binaries read the process environment only. `scripts/with-env.sh <file> <command>` loads a file first (variables already set in the shell win), which is how `make dev`, `make migrate`, `make seed`, and `make test-db` use `apps/api/.env.local`.

Invalid or missing variables stop the process with a dotted key and every offending name, for example `api.config.env.invalid ENVIRONMENT, PORT`.

## API (`apps/api/.env.local`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENVIRONMENT` | Yes | none | `local`, `development`, `staging`, or `production` |
| `HOST` | No | `127.0.0.1` | Bind address (`0.0.0.0` in containers) |
| `PORT` | No | `3000` | HTTP port |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, or `error` |
| `CORS_ALLOWED_ORIGINS` | No | none | Comma-separated hostnames (`app.example.com`) or suffixes (`.example.com`) browsers may call from. Localhost is always allowed in `local` |
| `DB_HOST` | Yes | none | Postgres host |
| `DB_PORT` | Yes | none | Postgres port |
| `DB_NAME` | Yes | none | Postgres database name |
| `DB_USER` | Yes | none | Postgres username |
| `DB_PASSWORD` | Yes | none | Postgres password (inject from your secret store outside `local`) |
| `DB_SSL` | No | off for `local`, on elsewhere | `true` or `false`; overrides the default |
| `DB_SSL_ROOT_CERT` | No | bundled Mozilla roots | PEM file with the CA that signed the server certificate (for example a cloud provider bundle) |
| `DB_READONLY_USER` | No | none | Must be `readonly` when set; used by `make migrate` to create the role |
| `DB_READONLY_PASSWORD` | No | none | Password for the readonly role; `make migrate` skips the role when both readonly variables are unset |
| `DATABASE_URL` | No | none | Only for `make test-db`: the server where `#[sqlx::test]` makes a throwaway database per test (`postgres://postgres:postgres@localhost:5432/postgres` locally) |
| `ATTACHMENTS_STORAGE` | No | `local` | Where attachment files live: `local` (the folder `ATTACHMENTS_DIR`) or `s3` (an S3-compatible bucket, the `S3_*` variables below) ([Attachments](#attachments)) |
| `ATTACHMENTS_DIR` | No | `data/attachments` | Folder for attachment files with `local` storage, one subfolder per user |
| `ATTACHMENTS_QUOTA_MB` | No | `1024` | Storage per user in MiB; an upload past it answers `507 QUOTA_EXCEEDED` |
| `ATTACHMENTS_GRACE_HOURS` | No | `24` | How long a file whose attachment record is deleted or missing stays before the hourly cleanup removes it |
| `S3_ENDPOINT` | No | `https://s3.<S3_REGION>.amazonaws.com` | With `s3` storage: base URL of the service, `https://` or `http://` (a MinIO on a private network, for example `http://minio:9000`) |
| `S3_REGION` | No | `us-east-1` | With `s3` storage: the region requests are signed for (MinIO accepts `us-east-1` unless configured otherwise) |
| `S3_BUCKET` | With `s3` | none | Bucket for the files; it must exist. Use one bucket (or none shared with other data) for Taskies |
| `S3_ACCESS_KEY_ID` | With `s3` | none | Access key with `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket` on the bucket |
| `S3_SECRET_ACCESS_KEY` | With `s3` | none | Its secret (inject from your secret store outside `local`); never logged |
| `S3_PATH_STYLE` | No | `false` | `true` for path-style URLs (`<endpoint>/<bucket>/<key>`), which MinIO and most self-hosted servers need; `false` puts the bucket in the host name, as AWS prefers |

With SSL on, connections use `verify-full`: the certificate must chain to a trusted root and match `DB_HOST`.

## Attachments

The API keeps attachment files in one of two stores (crate `taskies-storage`, the core `BlobStore` port), picked with `ATTACHMENTS_STORAGE`. Both keep each user's files apart and name a file by the SHA-256 of its attachment id, so file names never come from a request. One file may hold at most 25 MiB (the domain's `attachment::MAX_SIZE`).

| Storage | Where | Notes |
| --- | --- | --- |
| `local` (default) | `<ATTACHMENTS_DIR>/<user id>/<SHA-256 of the attachment id>` | No path reaches outside its user's folder; writes go to a temporary file that is flushed and renamed. Back the folder up with the database |
| `s3` | Object `<user id>/<SHA-256 of the attachment id>` in `S3_BUCKET` | AWS S3, MinIO, and other S3-compatible services. For the `lambda` binary, which has no lasting disk, and for servers that should not keep files themselves |

A restored database without its files serves `404` for the missing ones until a device uploads them again.

With `s3`, the adapter (cargo feature `s3` of `taskies-storage`, which the API turns on) signs each request with AWS Signature Version 4 as a presigned URL valid for five minutes (`rusty-s3`, which does no IO) and sends it with hyper over rustls on ring, which the API already uses. Details:

- Timeouts: 10 seconds to connect, 30 seconds for an answer (5 minutes for an upload), and a download fails when no bytes arrive for 30 seconds.
- Downloads stream from the bucket to the client; uploads are sent whole (at most 25 MiB).
- The hourly cleanup lists the bucket by user prefix (1,000 keys a page). Objects whose name Taskies did not make are never touched, so other files in the bucket are safe, but a dedicated bucket is simpler to reason about.
- A delete asks for the object first (`HEAD`), since S3 answers a delete the same way whether the object existed or not.
- HTTPS endpoints must have a certificate that chains to Mozilla's roots (bundled). The secret key and the signed URLs (they carry the signature and the access key id) are never logged; errors name the HTTP status and S3's error code only.
- Static access keys only: session tokens (the temporary credentials of an IAM role, as Lambda provides them) are not read yet, so give the function an IAM user's keys for the bucket.

For a local MinIO: `ATTACHMENTS_STORAGE=s3`, `S3_ENDPOINT=http://localhost:9000`, `S3_PATH_STYLE=true`, `S3_BUCKET=taskies`, and its access keys. `cargo test -p taskies-storage --features s3 -- --ignored` runs a round trip against it (the `S3_TEST_*` variables point the test elsewhere) and passes without checking anything when no server answers.

## Migrate and Seed Binaries

Both read the `DB_*` variables above, plus:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENVIRONMENT` | Yes | none | `seed` refuses to run in `production` |
| `LOG_LEVEL` | No | `info` | Log level |
| `SEED_DIR` | No | `packages/database/seed` | Root folder that holds seed folders |
| `SEED_SKIP_IF_POPULATED` | No | none | `1` enables `SEED_SKIP_QUERY` |
| `SEED_SKIP_QUERY` | No | none | SQL returning one boolean; `true` skips seed |

## Authentication

Sign-in is [rsauth](https://github.com/host39/rsauth) with passwords. Its routes are mounted at `/api/auth` (and `/api/admin` for administrators); every `/api/v1` route needs `Authorization: Bearer <token>` from `POST /api/auth/login` or `POST /api/auth/register`. rsauth reads these variables (blank counts as unset):

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_METHODS` | `password` | Enabled sign-in methods; Taskies uses `password` |
| `AUTH_REGISTRATION_OPEN` | `false` | Allow sign-ups after the first (administrator) account. The local sample sets `true` |
| `AUTH_SETUP_TOKEN` | random, logged once at startup (`rsauth.setup.token-issued`) | Token the first registration needs (16 or more characters). Set it when several instances run |
| `AUTH_SESSION_TTL_DAYS` | `30` | Sliding session lifetime |
| `AUTH_SESSION_MAX_DAYS` | `90` | Absolute session lifetime |
| `AUTH_TRUSTED_PROXIES` | empty | IPs or CIDRs whose `X-Forwarded-For` is trusted; list the reverse proxy, or every client shares its address in the per-IP limits |
| `AUTH_LOCKOUT_THRESHOLD` | `5` | Wrong passwords in a row before the account locks |
| `AUTH_LOCKOUT_MINUTES` | `15` | First lockout length (doubles each time) |
| `AUTH_LOCKOUT_MAX_MINUTES` | `1440` | Longest lockout |
| `AUTH_IP_FAILURE_LIMIT` | `30` | Failed logins per client IP per 15 minutes |
| `AUTH_RATE_LIMIT_PER_MINUTE` | `60` | Requests per client IP per minute to the public auth routes |

The API checks the `auth` schema at startup, so it needs a reachable, migrated database (`make migrate` runs rsauth's migrations before Taskies' own).

Public routes (no token required): `/`, `/health`, `/health/ready`, `/api/health`, `/doc`, `/ui`, and rsauth's public routes (`GET /api/auth/setup`, `POST /api/auth/register`, `POST /api/auth/login`).

## Web (`apps/web/.env.local`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PUBLIC_API_URL` | No | `http://localhost:3000` | Base URL for API requests from the browser (inlined at build time) |
