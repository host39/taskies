# Environment Variables

`make setup` copies the samples when the targets are missing:

| App | Sample | Target |
| --- | --- | --- |
| API | `apps/api/.env.sample` | `apps/api/.env.local` |
| Web | `apps/web/.env.example` | `apps/web/.env.local` |

Rust binaries read the process environment only. `scripts/with-env.sh <file> <command>` loads a file first (variables already set in the shell win), which is how `make dev`, `make migrate`, `make seed`, and the Postgres tests use `apps/api/.env.local`.

Invalid or missing variables stop the process with a dotted key and every offending name, for example `api.config.env.invalid ENVIRONMENT, PORT`.

## API (`apps/api/.env.local`)

Startup rejects unknown names beginning with `ASSISTANT_`, `ATTACHMENTS_`, `BACKUP_`, `CORS_` or `RECORDS_`, even if they are blank. The error lists the names without their values. Other environment variables may belong to the host, upstream RSAuth or another program.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENVIRONMENT` | Yes | none | `local`, `development`, `staging`, or `production` |
| `HOST` | No | `127.0.0.1` | Bind address. `local` requires loopback. A deployed container usually binds `0.0.0.0` behind the HTTPS proxy |
| `PORT` | No | `3000` | HTTP port |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, or `error` |
| `CORS_ALLOWED_ORIGINS` | No | none | Comma-separated exact origins (`https://app.example.com`, `tauri://localhost`) browsers may call from, without a path, wildcard or default port (`:443` for `https`); a malformed entry stops startup. Localhost over HTTP is always allowed in `local` |
| `AUTO_MIGRATE` | No | `true` | Apply pending migrations before listening. `false` requires [manually applied migrations](./deployment-container.md#migrations) and only verifies their history |
| `DB_HOST` | Yes | none | Postgres host |
| `DB_PORT` | Yes | none | Postgres port |
| `DB_NAME` | Yes | none | Postgres database name |
| `DB_USER` | Yes | none | Postgres username |
| `DB_PASSWORD` | Yes | none | Postgres password (inject from your secret store outside `local`) |
| `DB_SSL` | No | off for `local`, on elsewhere | `true` or `false`; overrides the default. With TLS the API offers the hybrid post-quantum key exchange X25519MLKEM768 first; the Postgres server needs OpenSSL 3.5 or later to agree on it ([privacy.md](./privacy.md#transport-security)) |
| `DB_SSL_ROOT_CERT` | No | bundled Mozilla roots | PEM file with the CA that signed the server certificate (for example a cloud provider bundle) |
| `DB_READONLY_USER` | No | none | Must be `readonly` when set; used by `make migrate` and `server migrate` to manage the role |
| `DB_READONLY_PASSWORD` | No | none | Password for the readonly role; `make migrate` skips the role when both readonly variables are unset |
| `DATABASE_URL` | No | none | Only for the ignored Postgres tests: the server where `#[sqlx::test]` makes a throwaway database per test (`postgres://postgres:postgres@localhost:5432/postgres` locally) |
| `ATTACHMENTS_STORAGE` | No | `local` | Where attachment files live: `local` (the folder `ATTACHMENTS_DIR`) or `s3` (an S3-compatible bucket, the `S3_*` variables below) ([Attachments](#attachments)) |
| `ATTACHMENTS_DIR` | No | `data/attachments` | Folder for attachment files with `local` storage, one subfolder per user |
| `RECORDS_QUOTA_MB` | No | `256` | PostgreSQL record storage per owner in MiB. Growth beyond the [budget](./deployment-container.md) returns `507 QUOTA_EXCEEDED`. Set the same value on every replica. |
| `ATTACHMENTS_QUOTA_MB` | No | `1024` | Storage per user in MiB; an upload past it answers `507 QUOTA_EXCEEDED`. Server backups need [up to three times as much memory](./backup.md#server-backups) |
| `ATTACHMENTS_GRACE_HOURS` | No | `24` | Hourly cleanup grace measured from the server-accepted deletion, or from the file write when no record exists |
| `BACKUP_KEY` | No | none | The age post-quantum secret key (`AGE-SECRET-KEY-PQ-1...`) server backups are encrypted to; without it (or `BACKUP_KEY_FILE`) server backups are off ([Backups](#backups)) |
| `BACKUP_KEY_FILE` | No | none | A file holding that key instead (for example a mounted secret), kept apart from the database; not with `BACKUP_KEY` |
| `BACKUP_DIR` | No | `data/backups` | The folder on the server that server backup files are written to, one subfolder per user; the only backup destination |
| `BACKUP_KEEP_MAX` | No | `30` | The most backups a user may keep (1 to 1000) |
| `BACKUP_STORAGE_MB` | No | `1024` | Backup storage per user in MiB; past it the oldest backups are deleted, never the newest |
| `BACKUP_NOW_MINUTES` | No | `10` | Separate cooldowns in minutes for manual backups and restores per account (`429 BACKUP_RATE_LIMITED`). One immediate Undo is allowed. Set `0` to disable cooldowns. Concurrent jobs still conflict, also those of different accounts |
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
| `s3` | Object `<user id>/<SHA-256 of the attachment id>` in `S3_BUCKET` | AWS S3, MinIO, and other S3-compatible services. For servers that should not keep files themselves |

All API processes use the same PostgreSQL account lock while they check the attachment quota and publish files. The quota counts stored attachment bytes, including files awaiting cleanup. Replacing a file counts its new size once. Local atomic replacement briefly needs space for both copies. A backup restore checks all missing files against the available quota before writing any. If they do not fit, free space and retry the restore.

Local attachment and backup storage creates directories with mode `0700` and files with mode `0600` on Unix. Existing directories and files retain their permissions until replaced. Cancelling a write removes its temporary file. Hourly cleanup starts one hour after the server starts and reclaims abandoned upload files at least one hour old. It leaves active writes alone.

Use separate locations for attachments and backups. New, empty locations are marked with the database installation ID and their storage purpose. Keep the markers when copying or restoring storage. Periodic cleanup, vault-reset cleanup and scheduled backups refuse a missing marker on existing storage or a marker for another installation or purpose. Periodic cleanup reports failures per account and continues with the other accounts. Before deleting, it checks that unindexed removal candidates account for at most half of the files in the accounts it could inspect. An account whose scan fails cannot increase the deletion budget. An attachment file written after its recorded deletion is kept because that record may come from an older database backup. Inspect the database connection, database backups and storage location when the server logs a refusal.

A restored database without its files serves `404` for the missing ones until a device uploads them again.

With `s3`, the adapter (cargo feature `s3` of `taskies-storage`, which the API turns on) signs each request with AWS Signature Version 4 as a presigned URL valid for five minutes (`rusty-s3`, which does no IO) and sends it with hyper over rustls on aws-lc-rs, which prefers the hybrid post-quantum key exchange X25519MLKEM768 ([privacy.md](./privacy.md#transport-security)). Details:

- Timeouts: 10 seconds to connect, 30 seconds for an answer (5 minutes for an upload), and a download fails when no bytes arrive for 30 seconds.
- Downloads stream from the bucket to the client; uploads are sent whole (at most 25 MiB).
- The hourly cleanup lists the bucket by user prefix (1,000 keys a page). Objects whose name Taskies did not make are never touched, so other files in the bucket are safe, but a dedicated bucket is simpler to reason about.
- A delete asks for the object first (`HEAD`), since S3 answers a delete the same way whether the object existed or not.
- HTTPS endpoints must have a certificate that chains to Mozilla's roots (bundled). The secret key and the signed URLs (they carry the signature and the access key id) are never logged; errors name the HTTP status and S3's error code only.
- Static access keys only: session tokens (the temporary credentials of an IAM role) are not read yet, so use an IAM user's keys for the bucket.

For a local MinIO, set `ATTACHMENTS_STORAGE=s3`, `S3_ENDPOINT=http://localhost:9000`, `S3_PATH_STYLE=true`, `S3_BUCKET=taskies`, and its access keys. On Linux x86-64, `bash packages/storage/tests/run-s3.sh` runs the storage round trip with a disposable local S3 gateway and bucket.

## Backups

Server backups ([backup.md](./backup.md#server-backups)) are off until the operator gives the API a key:

```sh
age-keygen -pq -o backup-key.txt   # age 1.3 or later; rage-keygen works too
BACKUP_KEY_FILE=/run/secrets/backup-key.txt
```

Every backup is encrypted to the key's public half, and restores need the secret half, so the API keeps it in memory. Keep a copy of `backup-key.txt` somewhere other than the server and the database: with it, `age -d -i backup-key.txt <file>` opens any backup file by hand; without it, no backup opens. Backup files live in the folder `BACKUP_DIR` names (one subfolder per user, named by the SHA-256 of the backup id), never in a bucket: point it at a disk, a mounted volume, or a network share you back up yourself. The server looks for due backups every minute and deletes files no backup lists every hour; deleting an account deletes its backup rows, and that hourly job then deletes the files.

## Android App

The Android app unlocks end-to-end encryption with security keys and passkeys through Credential Manager, which accepts the server's hostname as relying party only when the server lists the app in its Digital Asset Links ([e2ee.md](./e2ee.md#android-app)). The API serves `/.well-known/assetlinks.json` once the fingerprints are set; until then that path answers `404` and the app's keys fail with "The key could not be used."

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ANDROID_PACKAGE` | No | `app.taskies` | Package name of the Android app; change it only for an app built under another id |
| `ANDROID_CERT_FINGERPRINTS` | No | none | Comma-separated SHA-256 fingerprints of the certificates the APK is signed with, as `keytool -list -v` prints them (`14:6D:E9:...:44:E5`, 32 hex pairs). Set it to the fingerprint of the build people install (your release key, or the store's app signing key) |

The file must be reachable at `https://<host>/.well-known/assetlinks.json` of the host people type into the app, without a redirect, on the default HTTPS port 443 of that host (Credential Manager ignores other ports): behind a reverse proxy, route that path to the API.

## Migrate and Seed Binaries

The local `migrate` binary and `server migrate` apply migrations even when `AUTO_MIGRATE=false`. Only these manual commands use the optional `DB_READONLY_*` pair. Avoid passing those credentials to the running API.

The manual commands and `seed` use the database connection settings above. Only `seed` reads `SEED_*` variables.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENVIRONMENT` | Yes | none | `seed` refuses to run in `production` |
| `LOG_LEVEL` | No | `info` | Log level |
| `SEED_DIR` | No | `packages/database/seed` | Root folder that holds seed folders |
| `SEED_SKIP_IF_POPULATED` | No | none | `1` enables `SEED_SKIP_QUERY` |
| `SEED_SKIP_QUERY` | No | none | SQL returning one boolean; `true` skips seed |

## Authentication

Sign-in is [rsauth](https://github.com/atb00ker/rsauth) with passwords, OpenID Connect (for example Authelia), email codes and links, passkeys, and forward auth behind a reverse proxy, as `AUTH_METHODS` picks. Its routes are mounted at `/api/auth` (and `/api/admin` for administrators); every `/api/v1` route needs `Authorization: Bearer <token>`, the session token any of the methods returns. rsauth reads these variables (blank counts as unset). A setting that would do nothing, such as one of a method that is not in `AUTH_METHODS`, stops the start and is named in the log:

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_METHODS` | `password` | Enabled sign-in methods, comma-separated: `password`, `oidc`, `email`, `passkey`, `forward` (for example `password,oidc,email`). `passkey` needs `AUTH_MFA=true` and `AUTH_MFA_WEBAUTHN=true` ([Passkey Sign-In](#passkey-sign-in)), `forward` a reverse proxy ([Forward Auth](#forward-auth)). The web app shows the ones `GET /api/auth/setup` reports |
| `AUTH_PUBLIC_URL` | required | The address the web app, the desktop and phone apps and the other clients reach the API at, without a path: `https://tasks.example.com` with the web app and the API on one host, the API's own (`https://api.example.com`) when it has another one. Every sign-in is made for this address ([sync.md](./sync.md#authentication)), so with another value, or at another address, nobody signs in. `http://localhost:3000` and `http://127.0.0.1:3000` are two addresses. Behind a reverse proxy it is the proxy's `https` address. Plain `http` works for loopback addresses only |
| `AUTH_ENCRYPTION_KEY` | required | 32 random bytes as base64url (`openssl rand -base64 32 \| tr '+/' '-_'`), the key that seals RSAuth account data and server-openable vault keys. Without it the API does not start; staging and production refuse the sample's value. The same on every instance, from the secret store. Keep a copy apart from the database for as long as any database backup made under it: a restored backup needs the same key. Losing it can make data irrecoverable for accounts opened only through the server ([Encryption](./e2ee.md#recovery-and-loss)) |
| `AUTH_OPAQUE_KEY` | required while `password` is in `AUTH_METHODS` | The OPAQUE server setup of password sign-in (`opaque-v1:` and 128 bytes as base64url; see [Passwords](#passwords)). Without it the API does not start. A long-lived secret: the same on every instance, from the secret store, and backed up |
| `AUTH_OPAQUE_KEY_PREVIOUS` | unset | The setup `AUTH_OPAQUE_KEY` replaced, while a rotation moves records off it ([Rotate the Setup](#rotate-the-setup)). The API does not start when it is unreadable, equals the current setup, or is set without `password` in `AUTH_METHODS`; staging and production refuse the sample's value. A secret like the current setup |
| `AUTH_PASSWORD_MIN_LENGTH` | `15` | Minimum character count for a new password. Accepts 8 through 64. |
| `AUTH_OPAQUE_ENROLL_HOURS` | `72` | How long an enrollment token from an administrator (an invited or reset account) stays valid, 1 to 720 hours |
| `AUTH_REGISTRATION` | `off` | Password sign-ups after the first (administrator) account: `off`, `pending` (an administrator approves each, see [Signup Approval](#signup-approval)) or `open`. The local sample sets `open` |
| `AUTH_SETUP_TOKEN` | random, logged once at startup (`rsauth.setup.token-issued`) | Token that makes the first account the administrator (16 or more characters). Set it when several instances run. The sample's value is refused in staging and production |
| `AUTH_SESSION_TTL_DAYS` | `30` | Sliding session lifetime |
| `AUTH_SESSION_MAX_DAYS` | `90` | Absolute session lifetime |
| `AUTH_TRUSTED_PROXIES` | empty | IPs or CIDRs whose `X-Forwarded-For` is trusted. List the addresses of the reverse proxies. RSAuth refuses `/0` ranges |
| `AUTH_LOCKOUT_THRESHOLD` | `5` | Wrong passwords in a row before the account locks. A device that signed in to the account before counts for itself, so strangers cannot lock it out |
| `AUTH_LOCKOUT_MINUTES` | `15` | First lockout length (doubles each time) |
| `AUTH_LOCKOUT_MAX_MINUTES` | `60` | Longest lockout |
| `AUTH_IP_FAILURE_LIMIT` | `30` | Failed sign-ins (passwords and email codes) per client IP per 15 minutes |
| `AUTH_RATE_LIMIT_PER_MINUTE` | `60` | Requests per client IP per minute to the public auth routes |

Startup prepares the schema before rsauth is built: rsauth's `auth` migrations, then Taskies' own. With `AUTO_MIGRATE=false` run `server migrate` first.

Public routes (no token required): `/`, `/health`, `/health/ready`, `/api/health`, `/doc` and `/ui` (only in `local`), and rsauth's public routes (`GET /api/auth/setup`, `POST /api/auth/opaque/register/start` and `/finish`, `POST /api/auth/opaque/login/start` and `/finish`, `POST /api/auth/opaque/enroll/start` and `/finish`, `POST /api/auth/oidc/session`, `GET /api/auth/email/captcha`, `POST /api/auth/email/start`, `POST /api/auth/email/verify`, `POST /api/auth/passkey/begin` and `/finish`, `POST /api/auth/password/forgot` and `/reset`, `POST /api/auth/signup/review` and `/decide`), each only while its method or feature is on.

New OpenID Connect and email accounts wait for an administrator's approval by default (`pending`): they can sign in, and the web app keeps their session, but sync answers `403` until an administrator approves them, from the mailed link ([Signup Approval](#signup-approval)) or `POST /api/admin/users/{id}/approve`. On a first run without passwords, the web app asks for the setup token and, after the person signs in with the provider or an email code, calls `POST /api/auth/oidc/setup` or `/api/auth/email/setup`, which makes that account the approved administrator.

### Read Credentials for Sync Monitoring

Set `AUTH_READ_CREDENTIALS=true` to let a monitoring client read its account's sync status using its own credential. The option defaults to `false` and works with `AUTH_ACCESS_TOKENS` off. A read credential can use `GET /api/v1/sync/status` to see the account's highest record sequence and live record counts by type. This endpoint also accepts sessions. Record exchange, attachments, sharing, vault access and mutations require an interactive session.

1. Sign in interactively as the account to monitor. Complete any required second factor.
2. With the fresh session bearer, send `POST /api/auth/read-credentials` with `{"name":"Sync monitor","scopes":["read"],"expiresInDays":7}`. Choose a lifetime within `AUTH_ACCESS_TOKEN_MAX_DAYS`. Store the returned `data.token` privately. It is shown once.
3. End the temporary session with `POST /api/auth/logout`. Send the read credential as the bearer to the sync status endpoint.
4. To end access, send `DELETE /api/auth/read-credentials/current` with the credential itself and discard it. It also stops working on expiry, account disablement or other RSAuth access cutoffs, including password recovery. A stopped credential gets `401`.

### Passwords

Password sign-in is OPAQUE only (RFC 9807, rsauth ADR-011): the password never leaves the device. The web app (and the Tauri apps, which run it) and `taskies-mcp login` run rsauth's OPAQUE client, the web app as WebAssembly from `@taskies/wasm/crypto`; the server stores a record it cannot open. Sign-in, sign-up, and a password change take two round trips each (`/api/auth/opaque/{login,register,password}/start`, then `/finish`). There is no classic sign-in that sends the password, and no move from it: accounts from before OPAQUE must be enrolled again (an administrator's `POST /api/admin/users/{id}/enroll` hands out a one-time enrollment token), or registered anew.

Generate `AUTH_OPAQUE_KEY` once per deployment with rsauth's example, from a checkout of rsauth at the commit Taskies pins:

```sh
cargo run -p rsauth --example opaque-setup
```

(`rsauth::opaque::generate_setup()` makes the same.) The value names its suite: `opaque-v1:<base64url>` (rsauth ADR-018); a value without the prefix, or of another suite, stops the startup. A setup made before that change gets the prefix in front, and its records keep working. Keep it in the secret store and give every instance the same value. Every password record depends on it: losing it, or replacing it outright, makes every password fail, and those accounts must be enrolled again; to replace it, [rotate](#rotate-the-setup). The local sample carries a fixed value for development only; staging and production refuse it, also as `AUTH_OPAQUE_KEY_PREVIOUS`.

#### Rotate the Setup

The setup can be replaced without locking anyone out (rsauth ADR-017): the previous setup keeps answering the records made under it, and each client moves its record to the new setup right after its next password sign-in (the web app, the desktop and phone apps, and `taskies-mcp login` do this on their own; see [sync.md](./sync.md#authentication)).

1. Generate a new setup with the command above.
2. On every instance at once, move the current value of `AUTH_OPAQUE_KEY` to `AUTH_OPAQUE_KEY_PREVIOUS`, set the new one as `AUTH_OPAQUE_KEY`, and restart.
3. Watch `GET /api/admin/opaque/records` (an administrator's session, and a recent step-up while two-factor authentication is on): `previous` counts the records still under the previous setup and falls as people sign in.
4. Remove `AUTH_OPAQUE_KEY_PREVIOUS` once `previous` reaches `0`, or when the remaining accounts may recover their passwords: their records then get the fake answer (logged as `rsauth.opaque.setup-changed`), and they need a recovery by email or an administrator's enrollment.

A rekey gives the password a new export key, so the app wraps the vault's password slot again in the same step ([e2ee.md](./e2ee.md#password-slot)). After a suspected leak of the setup keep step 3 short: until a record moves, whoever holds the old setup and the record table can still guess its password offline.

### Two-Factor Authentication

Off by default. Set `AUTH_MFA=true` and `AUTH_MFA_KEY` (32 random bytes as base64url, `openssl rand -base64 32 | tr '+/' '-_'`, from the secret store) to ask for a second step after password and email sign-in: an authenticator app code or a recovery code. Add `AUTH_MFA_WEBAUTHN=true` with `AUTH_WEBAUTHN_RP_ID` (the web app's host name) and `AUTH_WEBAUTHN_ORIGINS` for security keys and passkeys. The other `AUTH_MFA_*` settings (required roles, lockout) are in the [rsauth integration guide](https://github.com/atb00ker/rsauth/blob/main/docs/integration.md#two-factor-authentication). The web app shows the second step; `taskies-mcp` cannot, so accounts with two-factor sign-in use `--token` there (or sign in at the OpenID Connect provider over [HTTP](./mcp.md#openid-connect)).

Adding or removing an authenticator, security key, or passkey ends other sessions and revokes personal access tokens by default. Programs using those tokens need new ones. Set `AUTH_ACCESS_TOKENS_END_ON_FACTOR_CHANGE=false` to let the account choose whether to revoke its tokens before the change. Removing a passkey or an email address requires another enabled way to sign in.

### Passkey Sign-In

Add `passkey` to `AUTH_METHODS` next to another method (for example `password,passkey`), with two-factor authentication and security keys on (`AUTH_MFA=true`, `AUTH_MFA_KEY`, `AUTH_MFA_WEBAUTHN=true`, `AUTH_WEBAUTHN_RP_ID`, `AUTH_WEBAUTHN_ORIGINS`); without them the API does not start. A signed-in person adds a key in Settings, Accounts with "Use it to sign in (passkey)", and from then on signs in with "Sign in with a passkey" or the username field's autofill, without a username or password and without a second step (rsauth ADR-015). Such a key is also a second factor after a password. Keys added before must be removed and added again to sign in. Every failure answers `401 PASSKEY_REJECTED` and counts against the client IP (`AUTH_IP_FAILURE_LIMIT`). Browsers only: the desktop and phone apps' web views lack WebAuthn.

### OpenID Connect

Add `oidc` to `AUTH_METHODS`. The web app runs the authorization code flow with PKCE (`S256`) against the provider in the browser and trades the ID token once for a Taskies session at `POST /api/auth/oidc/session`; the provider's tokens never reach the API otherwise. The desktop and phone apps run the same flow in the system browser ([sync.md](./sync.md#openid-connect-in-the-apps)).

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_OIDC_ISSUER` | required | The provider's issuer URL, exactly as its discovery document states it (`https`); changing it later gives everyone new accounts |
| `AUTH_OIDC_CLIENT_ID` | required | The client id registered at the provider |
| `AUTH_OIDC_NAME` | `OpenID Connect` | Shown on the button: "Sign in with Authelia" |
| `AUTH_OIDC_ALGORITHMS` | `RS256,ES256` | Accepted ID token signature algorithms |
| `AUTH_OIDC_CLOCK_SKEW_SECS` | `60` | Allowed clock difference |
| `AUTH_OIDC_KEYS_URL` | empty | Only for providers whose keys live on another origin than the issuer |
| `AUTH_OIDC_NEW_ACCOUNTS` | `pending` | `pending`: a first sign-in creates an account that waits for approval; `active`: usable at once |

The API fetches the provider's discovery document and keys over HTTPS (it honours `HTTPS_PROXY`). Register a **public** client (no secret) with a redirect URI for each app in use: the web app's `/auth/callback`, the desktop apps' loopback `http://127.0.0.1/callback` (any port), the API's `/api/oidc/app` for Android, and the [HTTP MCP server](./mcp.md#openid-connect)'s `/callback`. For example in Authelia's configuration (check the keys against your Authelia version):

```yaml
identity_providers:
  oidc:
    cors:
      # The browser redeems the code itself, from the web app's origin.
      endpoints: ['token']
      allowed_origins_from_client_redirect_uris: true
    clients:
      - client_id: 'taskies'
        client_name: 'Taskies'
        public: true
        token_endpoint_auth_method: 'none'
        authorization_policy: 'two_factor'
        require_pkce: true
        pkce_challenge_method: 'S256'
        redirect_uris:
          # The web app.
          - 'https://tasks.example.com/auth/callback'
          # Linux, Windows, and macOS: a loopback listener on a free port (RFC 8252 section 7.3).
          - 'http://127.0.0.1/callback'
          # Android: the API's page that opens the app (`app.taskies:/oidc`).
          - 'https://api.tasks.example.com/api/oidc/app'
          # AI clients: the sign-in page of `taskies-mcp http` (docs/mcp.md).
          - 'https://mcp.tasks.example.com/callback'
        scopes: ['openid', 'profile', 'email']
        response_types: ['code']
        grant_types: ['authorization_code']
        id_token_signed_response_alg: 'RS256'
```

With `AUTH_OIDC_ISSUER=https://auth.example.com`, `AUTH_OIDC_CLIENT_ID=taskies`, and `AUTH_OIDC_NAME=Authelia`. List one redirect URI per origin the web app is served from (`http://localhost:4000/auth/callback` for development). Who may sign in is decided at Authelia (`authorization_policy`, access control rules) and by `AUTH_OIDC_NEW_ACCOUNTS`. Revoking someone at Authelia does not end their Taskies sessions: disable the account in Taskies too.

The apps' redirect URIs: list `http://127.0.0.1/callback` without a port, since the desktop app listens on whichever port is free and providers match loopback addresses on any port (RFC 8252 section 7.3; Authelia's OAuth library does for public clients). Use the API's own address for `/api/oidc/app`, the one people type into the apps. Leave either out to keep OpenID Connect off for those apps; they still offer password and email sign-in where the server does.

#### Authelia-Only Build

Every release also carries `taskies-server-authelia-<version>-x86_64-linux-gnu.tar.gz`: the same `server` and `migrate`, built with OpenID Connect as the only sign-in method. Password, email, and passkey sign-in and security keys are compiled out (no code, routes, or crates of theirs), which suits a server where Authelia decides who signs in and runs the second factor. The SMTP mailer stays, for signup approval mail.

- Set `AUTH_METHODS=oidc` and the `AUTH_OIDC_*` settings above; the bundled `env.sample` already says `oidc`. Any other method in `AUTH_METHODS` stops the API at startup (`rsauth.config.invalid AUTH_METHODS`), and so do `AUTH_MFA_WEBAUTHN=true` and the settings of the other methods (`AUTH_OPAQUE_*`, `AUTH_REGISTRATION`, `AUTH_LOCKOUT_*`, `AUTH_EMAIL_*`).
- The first administrator signs in with Authelia on the first run and gives the setup token (`AUTH_SETUP_TOKEN`, or the one logged as `rsauth.setup.token-issued`), as with the regular build.
- Build it yourself with `cargo build --release -p taskies-api --no-default-features --features oidc,smtp --bin server`. `scripts/check-authelia.sh` lints that build without warnings and fails when its dependency graph holds a crate of another method (OPAQUE, WebAuthn, Microsoft); CI and the release job run it.

### Forward Auth

For the web app only, when a single sign-on portal such as Authelia already guards it at the reverse proxy (rsauth ADR-021). The proxy asks the portal who is signed in and passes the answer in `Remote-User`; the client trades that once for a Taskies session at `POST /api/auth/forward/session` (no body) and then sends the session token like after any other sign-in. The desktop and phone apps and AI clients do not pass a portal: they keep another method, best [OpenID Connect](#openid-connect) at the same Authelia. An account made through forward auth and one made through OpenID Connect are two accounts.

The web app shows "Sign in with Single Sign-On" when it is served from the same address as the API.

Add `forward` to `AUTH_METHODS` (for example `oidc,forward`).

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_FORWARD_PROVIDER` | required | The name accounts are linked under, for example `authelia` (lowercase letters, digits, `.`, `_`, `-`); changing it later gives everyone new accounts |
| `AUTH_FORWARD_PROXIES` | required | The address or range of the reverse proxy as the API sees it, 1 to 16 entries, never `/0`. Only a connection from one of them may name a user. Separate from `AUTH_TRUSTED_PROXIES` |
| `AUTH_FORWARD_USER_HEADER` | `Remote-User` | The header with the signed-in user, which accounts are linked by |
| `AUTH_FORWARD_NAME_HEADER` | `Remote-Name` | The header with the display name, which a new account starts with |
| `AUTH_FORWARD_NEW_ACCOUNTS` | `pending` | `pending`: a first sign-in creates an account that waits for approval; `active`: usable at once |

The API can check only which machine a connection comes from, so the deployment must hold the rest:

- **Only the proxy reaches the API**: no published port, a private network or a firewall. Anyone who reaches it from an address in `AUTH_FORWARD_PROXIES` can sign in as anyone.
- **The proxy removes `Remote-User` and `Remote-Name` from every request** and sets them only from the portal's answer.
- **The web app and the API share a host**, so the browser's portal cookie goes along with the exchange. Guard the web app and `/api/auth/forward/*`; leave the other `/api` paths to the API's own session check, or the apps, sync and AI clients meet the portal's login page.

For a combined deployment or another proxy, see [Taskies With Authelia](./authelia.md) for Docker Compose, Traefik, and nginx examples. Authelia's [proxy guides](https://www.authelia.com/integration/proxies/introduction/) cover the portal's side.

When Caddy serves a separate web bundle, use a `route` block to run the directives in order. In Caddy's default order, header removal would run after the portal sets the identity.

```caddyfile
tasks.example.com {
  route {
    # Never pass identity headers that a client wrote.
    request_header -Remote-User
    request_header -Remote-Name
    request_header -Remote-Email
    request_header -Remote-Groups

    @web not path /api /api/* /health /health/* /.well-known/assetlinks.json
    forward_auth @web authelia:9091 {
      uri /api/authz/forward-auth
      header_up -Authorization
      header_up -Proxy-Authorization
    }
    @exchange path /api/auth/forward/*
    forward_auth @exchange authelia:9091 {
      uri /api/authz/forward-auth
      header_up -Authorization
      header_up -Proxy-Authorization
      copy_headers Remote-User Remote-Name
    }

    @api path /api /api/* /health /health/* /.well-known/assetlinks.json
    reverse_proxy @api api:3000
    root * /srv/web
    try_files {path} /index.html
    file_server
  }
}
```

```sh
AUTH_METHODS=oidc,forward
AUTH_FORWARD_PROVIDER=authelia
AUTH_FORWARD_PROXIES=172.18.0.2   # Caddy's address on the API's network
```

The first administrator gives the setup token in the web app and picks "Sign in with Single Sign-On". Taskies exchanges the portal sign-in at `POST /api/auth/forward/session`, then authenticates `POST /api/auth/forward/setup` with that session and sends the setup token. Groups are not read: roles stay in Taskies. Signing out of the portal does not end Taskies sessions; disable the account in Taskies too.

### Email

Add `email` to `AUTH_METHODS` and configure a mailer ([Mail](#mail)); without one the API refuses to start. The server mails one challenge: a code (`ABCD-EFGH`) typed into the tab that asked, and a link that opens the web app's `/auth/email` page, which signs in only after "Continue signing in" is pressed (mail scanners open links first). The link page works in the browser that asked for the mail. Login and recovery links carry the server's `AUTH_PUBLIC_URL` so the app can match the pending request even when the API and web app have different origins. For email sign-in, use the emailed code if the browser did not request the mail.

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_EMAIL_LINK_URL` | required | The web app's link page: `https://<web app>/auth/email` (`http://localhost:4000/auth/email` in development). rsauth appends `#token=...` as a fragment, which never reaches a server |
| `AUTH_EMAIL_SECRET` | required | Server secret that keys the HMAC-SHA256 hashes codes and link tokens are stored as, so a copy of the database alone does not reveal them. At least 32 bytes of random text (`openssl rand -base64 32`), the same on every instance, from the secret store. Weak values (short, repetitive, placeholder words) stop the API at startup |
| `AUTH_EMAIL_SECRET_PREVIOUS` | empty | The secret before a rotation: mail sent under it still works. To rotate, move the old value here, set a new `AUTH_EMAIL_SECRET` everywhere, and remove this after `AUTH_EMAIL_TTL_MINUTES` |
| `AUTH_PRODUCT_NAME` | empty | Named in every mail (sign-in, recovery, signup), for example `Taskies` |
| `AUTH_PASSWORD_RECOVERY_URL` | empty | Turns on "Forgot password" while `password` is on too: the web app's recovery page, `https://<web app>/auth/recover` ([Password Recovery](#password-recovery)) |
| `AUTH_EMAIL_NEW_ACCOUNTS` | `off` | `off`: only addresses that an account confirmed get mail; `pending`: a first sign-in creates an account that waits for approval; `open`: an active account |
| `AUTH_EMAIL_TTL_MINUTES` | `15` | How long a code and its link work (1 to 60) |
| `AUTH_EMAIL_PER_HOUR` | `5` | Mails per address per hour |
| `AUTH_EMAIL_IP_PER_HOUR` | `30` | Requests for a mail per client IP per hour |
| `AUTH_EMAIL_CAPTCHA` | `true` | Run RSAuth’s ALTCHA challenge before sending a sign-in or recovery mail. Taskies bundles the widget and contacts the selected Taskies server for the challenge |
| `AUTH_RECENT_SIGNIN_MINUTES` | `10` | How recent a sign-in must be to change the account's email address or to set up its key vault (turning end-to-end encryption on) (1 to 1440); older sessions get `REAUTH_REQUIRED` and must sign in again. The first second factor and every sign-in passkey need a fresh confirmation too, but there the password or a mailed code is enough |

### Password Recovery

With `password` and `email` on and `AUTH_PASSWORD_RECOVERY_URL` set, the sign-in form offers "Forgot password?". The server mails a code and a link to the account's confirmed address (addresses are confirmed by email sign-in or an address change; others get no mail, and the answer is the same for every address). Enter the code in the tab that requested it or open the link to `/auth/recover`. A fresh browser can use the link when the sender explicitly matches the web app’s origin and the local API reports that password recovery is available. Separate API and web origins require the browser that requested the link, or the code in the original tab. The page removes the link credentials from the address bar and redeems the token only when the new password is submitted. Redeeming signs the account out everywhere and returns a one-time enrollment. The device registers the new password over OPAQUE (`/api/auth/opaque/enroll/start` and `/finish`). The server never sees the password, and the old password works until enrollment finishes. Taskies reports any sign-in passkeys that the server ended and names the address whose mailed codes can still sign in.

Settings show administrator password enrollment and two-step sign-in reset only when the server advertises each capability. RSAuth refuses a password reset that would remove the last second factor. Use another sign-in method you already set up, or request a separate administrator reset of two-step sign-in when the server offers it. Servers that only use email codes or an OpenID Connect provider do not offer password recovery.

After a successful reset, sign in again to sync. With **My Devices and the Server**, the server can open your existing encrypted data without asking for another secret. With **Only My Devices**, use a previously configured vault unlock method, such as a passphrase, a security key, or a recovery key. See [Taskies Account Encryption](./e2ee.md).

### Signup Approval

Accounts that wait for approval (password sign-ups with `AUTH_REGISTRATION=pending`, and new OpenID Connect or email accounts with `pending`) ask the administrators themselves: right after the sign-up the web app shows a form for an address to tell the answer to and a note, which posts to `POST /api/auth/signup`. The administrators get a mail with Approve and Reject links to the web app's `/auth/signup` page, which shows the request and decides only when the button is pressed, signed in as an administrator of that server in the app's settings. The person gets a mail with the decision; rejected accounts are deleted.

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_SIGNUP_LINK_URL` | empty | Turns signup requests on: the web app's decision page, `https://<web app>/auth/signup`. Needs a mailer |
| `AUTH_SIGNUP_NOTIFY` | the administrators | Addresses that get the requests, comma-separated, instead of every active administrator with a confirmed address |
| `AUTH_SIGNUP_TTL_DAYS` | `7` | How long the links work |
| `AUTH_SIGNUP_PER_HOUR` / `AUTH_SIGNUP_IP_PER_HOUR` | `20` / `3` | Request mails per hour in all; requests per client IP per hour |

With Authelia as the only identity provider, new people have no Authelia user to sign in with, since Authelia has no self-registration. Turn on `email` next to `oidc` with `AUTH_EMAIL_NEW_ACCOUNTS=pending`: existing Authelia users keep signing in through Authelia, and new people sign in with an email code, ask for approval, and are let in from the mail (rsauth ADR-014).

### Mail

rsauth's built-in SMTP mailer (its `smtp` feature, rsauth ADR-013: lettre over rustls on aws-lc-rs, which prefers the hybrid post-quantum key exchange X25519MLKEM768; [privacy.md](./privacy.md#transport-security)) sends email sign-in codes, recovery links, and signup mail. Without `AUTH_SMTP_URL` or `AUTH_SMTP_LOG` there is no mailer, and the API refuses to start with `email`, recovery, or signup requests on.

| Variable | Default | Description |
| --- | --- | --- |
| `AUTH_SMTP_URL` | none | The SMTP server, credentials in the URL: `smtps://user:password@mail.example.com` (TLS, port 465) or `smtp://user:password@mail.example.com:587?tls=required` (STARTTLS). Percent-encode reserved characters of the user and password. Inject it from your secret store; it is never logged |
| `AUTH_SMTP_FROM` | required with a mailer | The sender, `Taskies <taskies@example.com>` |
| `AUTH_SMTP_REPLY_TO` | none | The reply address |
| `AUTH_SMTP_TIMEOUT_SECONDS` | `10` | Connect and command timeout, 1 to 120 |
| `AUTH_SMTP_CHECK` | `false` | Connect once at startup, so a wrong host or password stops the API |
| `AUTH_SMTP_ALLOW_PLAIN` | `false` | `local` only: accept a URL without TLS, for a mail catcher. Refused anywhere else |
| `AUTH_SMTP_LOG` | `false` | `local` only: log the recipient and subject of each mail instead of sending it, never its code or link (so nobody can sign in with it). Refused anywhere else |

Locally, `docker compose` (`make dev`) runs [Mailpit](https://mailpit.axllent.org), and the sample sends to it (`AUTH_SMTP_URL=smtp://localhost:1025`): read the codes and links at <http://localhost:8025>. A failed delivery is logged as `rsauth.mail.send.failed` with the masked address; the person sees the same answer either way.

## AI Helper

Set `ASSISTANT_CONFIG_FILE` to the path of the private JSON file supplied by the Taskies server administrator. See [AI Helper](./assistant.md#server-configuration) for the file format. Leave it unset to keep the helper disabled.

`ASSISTANT_REQUESTS_PER_HOUR` is the most requests that one account can send to the provider in an hour, `240` by default and at least `1`. More get `429 ASSISTANT_RATE_LIMITED`. A message takes up to [12 requests](./assistant.md#server-configuration). Each API process counts on its own, so divide the number by your replicas. Choose a lower one if strangers can sign up or the provider charges for each token.
