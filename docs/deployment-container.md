# Container Deployment

[`apps/api/Dockerfile`](../apps/api/Dockerfile) builds a small Debian image with two binaries: `server` (the API) and `migrate` (migrations + readonly grants). The web app is a static bundle served separately.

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

The image sets `HOST=0.0.0.0` and `PORT=3000`. Provide the remaining variables from [env.md](./env.md); in production set `ENVIRONMENT=production` and inject `DB_PASSWORD` from your secret store. For sign-in set `AUTH_METHODS` (`password`, `oidc`, `email`, comma-separated), set `AUTH_SETUP_TOKEN` (or copy the generated one from the log, `rsauth.setup.token-issued`) to create the first administrator, decide on `AUTH_REGISTRATION_OPEN`, and list the reverse proxy in `AUTH_TRUSTED_PROXIES`.

- **OpenID Connect (Authelia):** register a public client with PKCE `S256` whose redirect URI is the web app's `https://<web app>/auth/callback`, allow the web app's origin to call the token endpoint (CORS), and set `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_NAME`. The API needs outbound HTTPS to the provider. Example in [env.md](./env.md#openid-connect).
- **Email:** set `AUTH_EMAIL_LINK_URL=https://<web app>/auth/email` (the web app's page, not the API), `AUTH_EMAIL_SECRET` (`openssl rand -base64 32`, from your secret store, the same on every instance), `AUTH_EMAIL_PRODUCT_NAME=Taskies`, `AUTH_EMAIL_NEW_ACCOUNTS`, and the mail server: `SMTP_URL` (`smtps://` or `smtp://...?tls=required`, from your secret store) and `SMTP_FROM`. The API needs outbound SMTP. See [env.md](./env.md#email).
- Serve the web app with `index.html` for `/auth/callback` and `/auth/email` like for its other routes.
- **TLS:** the API's own connections (Postgres, S3, SMTP) prefer the hybrid post-quantum key exchange X25519MLKEM768. Inbound HTTPS is the reverse proxy's job: let it offer X25519MLKEM768 too (Caddy 2.10 or later, nginx with OpenSSL 3.5 or later), and run Postgres on OpenSSL 3.5 or later to agree on it. See [privacy.md](./privacy.md#transport-security).

Health checks:

| Probe | Path |
| --- | --- |
| Liveness | `GET /health` |
| Readiness | `GET /health/ready` or `GET /api/health` (`503` while Postgres is unreachable) |

Attachment files go to `ATTACHMENTS_DIR` by default: mount a volume there and back it up with the database. To keep them out of the container, set `ATTACHMENTS_STORAGE=s3` and the `S3_*` variables (AWS S3, MinIO, or another S3-compatible service; [env.md](./env.md#attachments)), and inject `S3_SECRET_ACCESS_KEY` from your secret store.

The server stops accepting connections on `SIGTERM`, finishes in-flight requests, then closes the pool. It purges expired sessions every hour.

## Web App

```bash
pnpm install --frozen-lockfile
PUBLIC_API_URL=https://api.example.com pnpm --filter @taskies/web build
```

Serve `apps/web/dist` from any static host or CDN with a fallback to `index.html` for client-side routes, and list the web hostname in the API's `CORS_ALLOWED_ORIGINS`.
