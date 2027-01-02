# Container Deployment

The official image is `ghcr.io/host39/taskies`. It runs the web app and API together as UID and GID `10001` on Linux amd64 and arm64. The [scratch image](../apps/api/Dockerfile) contains the web bundle, `/server`, `/taskies-mcp` and a CA bundle. Provide PostgreSQL and an HTTPS reverse proxy. MCP runs separately from the same image.

## Verify a Release

Use a version from [Releases](https://github.com/host39/taskies/releases) that includes a container. The tag omits the initial `v`. The release workflow tests both architectures before tagging the image index. It adds BuildKit provenance and a software bill of materials (SBOM) per platform, then attests the combined digest with GitHub Actions.

```bash
version=0.1.0 # Replace with the published release version.
image="ghcr.io/host39/taskies:$version"
docker pull "$image"
digest=$(docker image inspect "$image" --format '{{index .RepoDigests 0}}')
gh attestation verify "oci://$digest" --repo host39/taskies
docker buildx imagetools inspect "$digest" --format '{{json .SBOM}}'
```

Use the verified digest for deployment. On a private registry, authenticate Docker and the GitHub CLI first. A manually dispatched archive rebuild does not publish a new image.

## Build Locally

A local build takes the same production web bundle as the web archive. Build from a clean checkout with the [build prerequisites](./dev.md#prerequisites), including Make. Review the embedded SQL in `packages/database/migrations/`.

```bash
make tools
pnpm install --frozen-lockfile
make wasm
pnpm --filter @taskies/web build
docker build -f apps/api/Dockerfile -t taskies-api .
bash scripts/test-container.sh taskies-api
```

The test uses a disposable PostgreSQL container and generated credentials, checks web routes, registers and signs in an administrator, and stops the test database to verify Docker reports the server unhealthy. For a local deployment set `digest=taskies-api` in the commands below.

## Run

This pre-release changes the RSAuth database baseline. Use a fresh PostgreSQL database for this build. Keep the existing instance and its backups until you have verified the new deployment.

Create the PostgreSQL database first. Store the [API environment](./env.md) outside the repository, for example in a protected `/etc/taskies/api.env` file. Set `ENVIRONMENT=production` and `HOST=0.0.0.0` inside the container, set up sign-in (below) and supply `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`. Use a hostname reachable from the container. PostgreSQL TLS verification defaults to on in production. For a private CA, mount its certificate read-only and set `DB_SSL_ROOT_CERT` to the path inside the container.

Release archives include a production `env.sample` with registration off and generation commands for required secrets. The source checkout has the same template at [`apps/api/.env.production.sample`](../apps/api/.env.production.sample). The separate local development sample uses public credentials and is restricted to a loopback listener and a loopback sign-in URL.

### Sign-In

For sign-in set `AUTH_PUBLIC_URL` to the address the apps reach the API at (`https://tasks.example.com`, or `https://api.example.com` when the API has a host of its own; [env.md](./env.md#authentication)), set `AUTH_METHODS` (`password`, `oidc`, `email`, `passkey`, `forward`, comma-separated) and only the settings of those methods, with `password` also `AUTH_OPAQUE_KEY` from your secret store (generate it once, [env.md](./env.md#passwords)), set `AUTH_ENCRYPTION_KEY` (`openssl rand -base64 32 | tr '+/' '-_'`, from your secret store, with a copy kept apart from the database backups), set `AUTH_SETUP_TOKEN` (or copy the generated one from the log, `rsauth.setup.token-issued`) to create the first administrator, decide on `AUTH_REGISTRATION` (`off`, `pending` or `open`), and list the reverse proxy in `AUTH_TRUSTED_PROXIES`.

- **OpenID Connect (Authelia):** register a public client with PKCE `S256` whose redirect URI is the web app's `https://<web app>/auth/callback`, allow the web app's origin to call the token endpoint (CORS), and set `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_NAME`. The API needs outbound HTTPS to the provider. Example in [env.md](./env.md#openid-connect).
- **Forward auth:** a portal such as Authelia at the reverse proxy can sign people in to the web app without a second login. The API must then be reachable only through that proxy. Caddy example and rules in [env.md](./env.md#forward-auth).
- **Email:** set `AUTH_EMAIL_LINK_URL=https://<web app>/auth/email` (the web app's page, not the API), `AUTH_EMAIL_SECRET` (`openssl rand -base64 32`, from your secret store, the same on every instance), `AUTH_PRODUCT_NAME=Taskies`, `AUTH_EMAIL_NEW_ACCOUNTS`, and the mail server: `AUTH_SMTP_URL` (`smtps://` or `smtp://...?tls=required`, from your secret store) and `AUTH_SMTP_FROM`. The API needs outbound SMTP. See [env.md](./env.md#email).
- **Recovery and signup requests:** set `AUTH_PASSWORD_RECOVERY_URL=https://<web app>/auth/recover` for "Forgot password" (needs `password` and `email`), and `AUTH_SIGNUP_LINK_URL=https://<web app>/auth/signup` so accounts that wait for approval can ask the administrators by mail. See [env.md](./env.md#signup-approval).
- Serve the web app with `index.html` for `/auth/callback`, `/auth/email`, and `/auth/captcha` like for its other routes.
- **TLS:** the API's own connections (Postgres, S3, SMTP) prefer the hybrid post-quantum key exchange X25519MLKEM768. Inbound HTTPS is the reverse proxy's job: let it offer X25519MLKEM768 too (Caddy 2.10 or later, nginx with OpenSSL 3.5 or later), and run Postgres on OpenSSL 3.5 or later to agree on it. See [privacy.md](./privacy.md#transport-security).

For a reverse proxy running on the host, publish the HTTP port on loopback. Allow request bodies up to 15 MiB on `/api/auth/vault/rotate` and 12 MiB on `/api/v1/lists/keys` so clients can rotate keys for large accounts.

```bash
docker run -d --name taskies-api --read-only \
  --env-file /etc/taskies/api.env \
  -v taskies-data:/data -p 127.0.0.1:3000:3000 "$digest"
curl --fail http://127.0.0.1:3000/health/ready
```

Run the probe once the server logs `api.server.listening`. Terminate TLS at the proxy and forward requests to `http://127.0.0.1:3000`. For a proxy in Docker, use a shared private network and forward to `http://taskies-api:3000` without publishing the port. Keep the API off the public network.

The server closes a connection that has not sent its request headers within 10 seconds and holds at most 1,024 connections at once. Other connections wait for admission. The server allows 30 seconds to read the request body and prepare response headers. Attachment uploads, downloads and backup restores get 10 minutes. A timeout returns `408 REQUEST_TIMEOUT`. These deadlines do not interrupt a streamed response after the headers are ready. Allow at least these intervals at the proxy.

Each API process admits three concurrent authenticated requests per account under `/api/v1`, including at most one attachment upload and one assistant answer. The assistant also has eight slots across all accounts, takes bodies of up to 512 KiB and gives each account [240 requests an hour](./env.md#ai-helper). Requests over the limit receive `429`. A stream holds its slot until completion or disconnect. Sync pulls without writes can run together and still wait for pending writes to the account and its joined lists. PostgreSQL limits each wait for an account lock to two seconds. Clients can retry `429 ACCOUNT_BUSY` shortly.

The runtime PostgreSQL pool waits up to five seconds for a connection and gives ordinary statements 20 seconds. Taskies responds with `503 DATABASE_BUSY` and `Retry-After` when one of those limits is reached. The account restore transaction allows two minutes per statement and keeps the existing account lock limit. Startup migrations use a separate connection without the ordinary statement limit.

A sync page contains up to 1,000 rows and 1 MiB of stored JSON data, plus record keys, metadata and the other response fields. A single larger historical row travels alone to keep sync moving. PostgreSQL returns one extra row to detect the next page. Local uploads stage incoming chunks in a private file. The S3 adapter buffers one file per uploading account for its atomic PUT, up to 25 MiB plus encryption overhead. These are payload bounds. Process memory also includes request parsing, shared record filtering, response serialization, background jobs and concurrent accounts. A server backup or restore needs [several times the size of the account's files](./backup.md#server-backups), one at a time.

PostgreSQL charges each owner up to `RECORDS_QUOTA_MB` (default 256 MiB) for records, independently of the attachment quota. Each row costs 128 bytes plus the byte length of its ID and the stored sizes of its JSON and any paired deletion proof. Tombstones retain their key and proof. When a batch would increase storage beyond the limit, it rolls back with `507 QUOTA_EXCEEDED`. Existing over-quota data remains readable. Updates and deletions that keep or reduce usage are allowed.

## Migrations

By default (`AUTO_MIGRATE=true`), startup applies pending [migrations](./adr/002-database-migrations-and-seed.md), rsauth's `auth` schema before Taskies' tables, under a PostgreSQL advisory lock before binding the HTTP port. The database account needs schema migration privileges. Back up persistent data before upgrading. Startup never seeds data or changes roles.

To use an API account without schema privileges, run a one-off command with separate migration credentials before starting each release.

```bash
docker run --rm --read-only --env-file /etc/taskies/migrate.env "$digest" migrate
```

This invokes `/server migrate` and exits. Supply the same database and environment settings as the API with a user allowed to apply SQL. Only set `DB_READONLY_USER` and `DB_READONLY_PASSWORD` on this command if you also want to manage the readonly role.

Set `AUTO_MIGRATE=false` in the API environment and grant the runtime user `SELECT` on `_sqlx_migrations` alongside its application permissions. This mode requires an exact match between successful migration records and the embedded versions and checksums. The same command applies rsauth's `auth` migrations first, and rsauth refuses to start against an `auth` schema that is out of date. Missing history, a mismatch or a database failure stops startup before the server listens.

## Files

Attachment files go to `ATTACHMENTS_DIR` by default: mount a volume there and back it up with the database. To keep them out of the container, set `ATTACHMENTS_STORAGE=s3` and the `S3_*` variables (AWS S3, MinIO, or another S3-compatible service; [env.md](./env.md#attachments)), and inject `S3_SECRET_ACCESS_KEY` from your secret store. The container is read-only, so without S3 add `-v taskies-data:/data` to the run command: the defaults (`data/attachments`, and `data/backups` when [backups](./env.md#backups) are on) resolve to `/data`, which UID `10001` can write.

## Health Checks

Docker runs `/server health` every 15 seconds, with a 30-second startup grace period. The command asks the running server for `/health/ready`. It exits with 0 on HTTP 200 and 1 on any other status, connection error or timeout. Three consecutive failures mark the container unhealthy. Run `docker exec taskies-api /server health` to check it immediately. The command needs no shell or external HTTP client.

| Probe | Path |
| --- | --- |
| Liveness | `GET /health` |
| Readiness | `GET /health/ready` or `GET /api/health` returns `503` if PostgreSQL becomes unreachable after startup |

On `SIGTERM` the server stops accepting connections, gives in-flight requests 8 seconds to finish, drops the rest and closes the pool. `docker stop` kills a container after 10 seconds, so raise its `--time` together with `Limits::shutdown` in `apps/api/src/helpers/serve.rs`. It purges expired sessions every hour.

## MCP

The API serves no MCP tools ([mcp.md](./mcp.md)). For AI clients that need a URL, run the HTTP transport of `taskies-mcp` from the same image as its own container, here or on another machine (a Raspberry Pi in front of a larger API server works). It is a sync client of the API and its own OAuth server: it needs no database, no secrets, and no variables of the API, only the API's address and its own public address.

```bash
docker run -d --name taskies-mcp --no-healthcheck --read-only -p 3100:3100 \
  -e TASKIES_MCP_SERVER=https://api.example.com \
  -e TASKIES_MCP_URL=https://mcp.example.com \
  -e TASKIES_MCP_LISTEN=0.0.0.0:3100 \
  --entrypoint /taskies-mcp "$digest" http
```

- Publish the whole host through the reverse proxy over HTTPS (`https://mcp.example.com`): `/mcp`, the sign-in routes `/authorize`, `/callback`, `/token`, `/register`, and `/.well-known/oauth-*`. `TASKIES_MCP_URL` is that address; AI clients add `https://mcp.example.com/mcp`.
- `TASKIES_MCP_SERVER` is the API's base URL. When that is not the API's `AUTH_PUBLIC_URL`, set `TASKIES_MCP_APP_URL` to it: sign-ins are made for that address. To reach the API over a private network without TLS (`http://api:3000` on a Docker network), also set `TASKIES_MCP_ALLOW_HTTP=true`; never across the internet, as session tokens would travel in the clear.
- With OpenID Connect on the API, register `https://mcp.example.com/callback` as another redirect URI of the same client ([mcp.md](./mcp.md#openid-connect)); the container then needs outbound HTTPS to the provider. Do not put a portal in front of this host: AI clients cannot pass it.
- `TASKIES_MCP_ORIGINS` lists browser origins that may call `/mcp` (comma-separated); requests with any other `Origin` header are refused.
- It keeps sign-ins, data keys and records in memory and nothing on disk, so it needs no volume; after a restart people sign in again. Hosted logs go to stderr. By default they include sign-ins, session endings and tool names. Set `TASKIES_MCP_LOG=warn` to reduce output.
- Whoever runs it can read the tasks of everyone who signs in there, encrypted accounts included ([mcp.md](./mcp.md#trust)).
- On the MCP server, set `TASKIES_MCP_TRUSTED_PROXIES` to the addresses or narrow CIDR ranges of your reverse proxies. Configure those proxies to set or append the real visitor address in `X-Forwarded-For`. With no trusted proxy the socket peer counts as the visitor.
- On the API, add the MCP server's dedicated source address to `AUTH_TRUSTED_PROXIES` so rsauth uses the visitor address MCP supplies. If another proxy sits between them, configure each trusted hop. Never trust a shared client network. Without this setting the API counts all MCP sign-in failures against one address, and one visitor can interrupt other people's sign-ins. Per-account lockout still applies.

## Web App

The image sets `TASKIES_WEB_DIR=/web`. At startup, the server loads the built assets and the content security policy from `index.html`. Browser pages such as `/today` and `/auth/callback` get that page and policy. API, health, app association and MCP paths keep their own responses. A standalone server binary with `TASKIES_WEB_DIR` unset continues to serve API information at `/`. To use a standalone binary with the web app, set the variable to a trusted production build directory and restart after changing the bundle.

The web build prepares Brotli and gzip copies of compressible assets. The server chooses a copy using `Accept-Encoding` and sends `Vary: Accept-Encoding`. The page, icons and service worker use ETags so browsers can revalidate them without downloading the bytes again. API responses use their existing encoding.

To deploy the web app on a separate host, build the production bundle. People enter the API address when connecting a Taskies account.

```bash
pnpm install --frozen-lockfile
make wasm
pnpm --filter @taskies/web build
```

Serve `apps/web/dist` from a static host with a fallback to `index.html` for client-side routes. [pwa.md](pwa.md#serving-it) has the headers that the installed web app needs. Add the web origin (`https://app.example.com`) to the API's `CORS_ALLOWED_ORIGINS`.

## Server Account Management

Sign in as an administrator in the web app. Open **Settings → Accounts and Sync**, choose the account for the server, then open **Manage Server Accounts**. With `AUTH_REGISTRATION=off`, use **Invite Account** and share the single-use password setup link privately. The web host must serve `index.html` for `/auth/enroll`. With `AUTH_REGISTRATION=pending`, approve accounts from the same page. RSAuth checks the administrator role and can require a recent confirmation before changing an account.

- **Lost device or departing user.** Disable the account to end its Taskies sessions and stop sign-in and sync. Device-local copies are unaffected. For continued access, help the account owner recover on a trusted device before enabling it again.
- **Leaked password.** Disable the account first, then use **Reset Password** and send the new one-use link to the owner through a trusted channel. Review the other sign-in methods before enabling the account. To remove an obsolete email address, use **Remove Email Address**. If the person also lost their second factors, **Reset Two-Step Sign-In** is available when `AUTH_MFA_ADMIN_RESET` is enabled. Resetting the sign-in password does not recover an end-to-end encryption password or key.
- **Locked administrator.** Use a known device or configured recovery by email first. Another administrator can use **Unlock Account**. If you have database operator access and the only administrator is locked out, run the following command using credentials with permission to execute RSAuth's account-unlock function on that database.

  ```bash
  docker run --rm --read-only --env-file /etc/taskies/operator.env taskies-api unlock <username>
  ```

  This invokes `/server unlock <username>` in the image. It clears the password lockout for that account and its known devices. The command keeps the password, active sessions, account state, and second factors intact.
