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

| `ATTACHMENTS_DIR` | No | `data/attachments` | Folder for attachment files, one subfolder per user ([Attachments](#attachments)) |
| `ATTACHMENTS_QUOTA_MB` | No | `1024` | Storage per user in MiB; an upload past it answers `507 QUOTA_EXCEEDED` |
| `ATTACHMENTS_GRACE_HOURS` | No | `24` | How long a file whose attachment record is deleted or missing stays before the hourly cleanup removes it |

With SSL on, connections use `verify-full`: the certificate must chain to a trusted root and match `DB_HOST`.

## Attachments

The `server` binary keeps attachment files on local disk under `ATTACHMENTS_DIR` (crate `taskies-storage`, the core `BlobStore` port): `<dir>/<user id>/<SHA-256 of the attachment id>`. File names never come from a request, so no path reaches outside its user's folder; writes go to a temporary file that is flushed and renamed. One file may hold at most 25 MiB (the domain's `attachment::MAX_SIZE`). Back the folder up with the database: a restored database without its files serves `404` for the missing ones until a device uploads them again.

The `lambda` binary has no lasting disk; attachments there need the S3-compatible adapter, which is the next step: a second `BlobStore` implementation in `taskies-storage` behind a cargo feature. No small S3 client that fits the pinned tokio and hyper versions is in the dependency tree yet (`rusty-s3`, which only signs requests, with a `hyper-util` client on rustls is the likely pair), so it is not built.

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
