# Container Deployment

[`apps/api/Dockerfile`](../apps/api/Dockerfile) builds a small Debian image with three binaries: `server` (the API), `migrate` (migrations + readonly grants), and `taskies-mcp` (the MCP server, see [MCP](#mcp)). The web app is a static bundle served separately.

## Build

From the repository root:

```bash
docker build -f apps/api/Dockerfile -t taskies-api .
```

## Run

Apply migrations first, as a one-off task (rsauth's `auth` schema, then Taskies' tables), then start the API. The API refuses to start against a database whose `auth` schema is out of date:

```bash
docker run --rm --env-file api.env taskies-api migrate
```

```bash
docker run -d --env-file api.env -p 3000:3000 taskies-api
```

The image sets `HOST=0.0.0.0` and `PORT=3000`. Provide the remaining variables from [env.md](./env.md); in production set `ENVIRONMENT=production` and inject `DB_PASSWORD` from your secret store. For sign-in set `AUTH_METHODS` (`password`, `oidc`, `email`, `passkey`, `forward`, comma-separated), with `password` also `AUTH_OPAQUE_SETUP` from your secret store (generate it once, [env.md](./env.md#passwords)), set `AUTH_ENCRYPTION_KEY` (`openssl rand -base64 32 | tr '+/' '-_'`, from your secret store, with a copy kept apart from the database backups), set `AUTH_SETUP_TOKEN` (or copy the generated one from the log, `rsauth.setup.token-issued`) to create the first administrator, decide on `AUTH_REGISTRATION` (`off`, `pending` or `open`), and list the reverse proxy in `AUTH_TRUSTED_PROXIES`.

- **OpenID Connect (Authelia):** register a public client with PKCE `S256` whose redirect URI is the web app's `https://<web app>/auth/callback`, allow the web app's origin to call the token endpoint (CORS), and set `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_NAME`. The API needs outbound HTTPS to the provider. Example in [env.md](./env.md#openid-connect).
- **Forward auth:** a portal such as Authelia at the reverse proxy can sign people in to the web app without a second login. The API must then be reachable only through that proxy. Caddy example and rules in [env.md](./env.md#forward-auth).
- **Email:** set `AUTH_EMAIL_LINK_URL=https://<web app>/auth/email` (the web app's page, not the API), `AUTH_EMAIL_SECRET` (`openssl rand -base64 32`, from your secret store, the same on every instance), `AUTH_PRODUCT_NAME=Taskies`, `AUTH_EMAIL_NEW_ACCOUNTS`, and the mail server: `AUTH_SMTP_URL` (`smtps://` or `smtp://...?tls=required`, from your secret store) and `AUTH_SMTP_FROM`. The API needs outbound SMTP. See [env.md](./env.md#email).
- **Recovery and signup requests:** set `AUTH_PASSWORD_RECOVERY_URL=https://<web app>/auth/recover` for "Forgot password" (needs `password` and `email`), and `AUTH_SIGNUP_LINK_URL=https://<web app>/auth/signup` so accounts that wait for approval can ask the administrators by mail. See [env.md](./env.md#signup-approval).
- Serve the web app with `index.html` for `/auth/callback` and `/auth/email` like for its other routes.
- **TLS:** the API's own connections (Postgres, S3, SMTP) prefer the hybrid post-quantum key exchange X25519MLKEM768. Inbound HTTPS is the reverse proxy's job: let it offer X25519MLKEM768 too (Caddy 2.10 or later, nginx with OpenSSL 3.5 or later), and run Postgres on OpenSSL 3.5 or later to agree on it. See [privacy.md](./privacy.md#transport-security).

Health checks:

| Probe | Path |
| --- | --- |
| Liveness | `GET /health` |
| Readiness | `GET /health/ready` or `GET /api/health` (`503` while Postgres is unreachable) |

Attachment files go to `ATTACHMENTS_DIR` by default: mount a volume there and back it up with the database. To keep them out of the container, set `ATTACHMENTS_STORAGE=s3` and the `S3_*` variables (AWS S3, MinIO, or another S3-compatible service; [env.md](./env.md#attachments)), and inject `S3_SECRET_ACCESS_KEY` from your secret store.

The server closes a connection that has not sent its request headers within 10 seconds and holds at most 1,024 connections at once (more wait to be accepted). A request, including reading its body, that takes longer than 30 seconds, or 10 minutes for the signed-in routes under `/api/v1` (uploads, first syncs, restores), gets `408 REQUEST_TIMEOUT`. The proxy's own timeouts should not be shorter.

The server stops accepting connections on `SIGTERM`, finishes in-flight requests, then closes the pool. It purges expired sessions every hour.

## MCP

The API serves no MCP tools ([mcp.md](./mcp.md)). For AI clients that need a URL, run the HTTP transport of `taskies-mcp` from the same image as its own container, here or on another machine (a Raspberry Pi in front of a larger API server works). It is a sync client of the API and its own OAuth server: it needs no database, no secrets, and no variables of the API, only the API's address and its own public address.

```bash
docker run -d --name taskies-mcp -p 3100:3100 \
  -e TASKIES_MCP_SERVER=https://api.example.com \
  -e TASKIES_MCP_URL=https://mcp.example.com \
  -e TASKIES_MCP_LISTEN=0.0.0.0:3100 \
  taskies-api taskies-mcp http
```

- Publish the whole host through the reverse proxy over HTTPS (`https://mcp.example.com`): `/mcp`, the sign-in routes `/authorize`, `/callback`, `/unlock`, `/token`, `/register`, and `/.well-known/oauth-*`. `TASKIES_MCP_URL` is that address; AI clients add `https://mcp.example.com/mcp`.
- `TASKIES_MCP_SERVER` is the API's base URL. To reach it over a private network without TLS (`http://api:3000` on a Docker network), also set `TASKIES_MCP_ALLOW_HTTP=true`; never across the internet, as session tokens would travel in the clear.
- With OpenID Connect on the API, register `https://mcp.example.com/callback` as another redirect URI of the same client ([mcp.md](./mcp.md#openid-connect)); the container then needs outbound HTTPS to the provider. Do not put a portal in front of this host: AI clients cannot pass it.
- `TASKIES_MCP_ORIGINS` lists browser origins that may call `/mcp` (comma-separated); requests with any other `Origin` header are refused.
- It keeps sign-ins, data keys and records in memory and nothing on disk, so it needs no volume; after a restart people sign in again. Logs go to stderr; `TASKIES_MCP_LOG=info` logs sign-ins and each tool call by name, never a secret.
- Whoever runs it can read the tasks of everyone who signs in there, encrypted accounts included ([mcp.md](./mcp.md#trust)).
- Every sign-in through it reaches the API from its address, so the API's per-address limit (`AUTH_IP_FAILURE_LIMIT`, [env.md](./env.md#authentication)) counts the failed sign-ins of everyone using it together; the per-account lockout still applies to each account.

## Web App

```bash
pnpm install --frozen-lockfile
PUBLIC_API_URL=https://api.example.com pnpm --filter @taskies/web build
```

Serve `apps/web/dist` from any static host or CDN with a fallback to `index.html` for client-side routes, and list the web origin (`https://tasks.example.com`) in the API's `CORS_ALLOWED_ORIGINS`.
