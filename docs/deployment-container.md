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

The image sets `HOST=0.0.0.0` and `PORT=3000`. Provide the remaining variables from [env.md](./env.md); in production set `ENVIRONMENT=production` and inject `DB_PASSWORD` from your secret store. For sign-in set `AUTH_METHODS=password`, set `AUTH_SETUP_TOKEN` (or copy the generated one from the log, `rsauth.setup.token-issued`) to create the first account, decide on `AUTH_REGISTRATION_OPEN`, and list the reverse proxy in `AUTH_TRUSTED_PROXIES`.

Health checks:

| Probe | Path |
| --- | --- |
| Liveness | `GET /health` |
| Readiness | `GET /health/ready` or `GET /api/health` (`503` while Postgres is unreachable) |

The server stops accepting connections on `SIGTERM`, finishes in-flight requests, then closes the pool. It purges expired sessions every hour.

## Web App

```bash
pnpm install --frozen-lockfile
PUBLIC_API_URL=https://api.example.com pnpm --filter @taskies/web build
```

Serve `apps/web/dist` from any static host or CDN with a fallback to `index.html` for client-side routes, and list the web hostname in the API's `CORS_ALLOWED_ORIGINS`.
