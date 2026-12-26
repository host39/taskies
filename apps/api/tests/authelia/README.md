# Authelia Browser Smoke Test

This test uses the real Authelia release, Chromium, a built Taskies web app, and the Taskies API. It creates a private database in the supplied test PostgreSQL container and removes it afterward. The fixture creates a temporary user, certificate, signing key and Taskies setup token. It leaves existing databases and accounts alone.

The browser adds a Taskies account, signs in to Authelia, returns through the public-client PKCE callback, and sets up the first administrator. The test verifies the administrator settings entry and a successful authenticated sync. Installed desktop loopback and Android deep-link callbacks are separate checks. For deployment configuration, see [OpenID Connect](../../../../docs/env.md#openid-connect).

On Linux x64, build the API and web app, then run against a disposable PostgreSQL container exposed on loopback. The fixture expects the same PostgreSQL test credentials as the [API sample](../../.env.sample) and uses loopback ports 5485–5487.

```bash
cargo build --release --locked -p taskies-api --bin server
make wasm
PUBLIC_API_URL=http://127.0.0.1:5486 pnpm --filter @taskies/web build
AUTHELIA_TEST_POSTGRES_CONTAINER=my-test-postgres CHROME_BIN=chromium \
  bash apps/api/tests/authelia/run.sh
```

Use `AUTHELIA_TEST_API` for another local API binary. `AUTHELIA_TEST_ARCHIVE` can supply a downloaded copy of the exact Authelia release archive. The runner always verifies the pinned SHA-256 before extraction.

Set `AUTHELIA_TEST_MODE=forward` to check reverse-proxy sign-in. The test-only HTTPS proxy on port 5488 lets Authelia authenticate the browser, then verifies first-run setup, signing out of Taskies, and signing back in with the portal session. The Taskies bearer session is used for sync.

Add `AUTHELIA_TEST_PROXY=caddy` to run the same checks through a pinned Caddy image on a Linux Docker host with host networking. The fixture serves the built app and adapts the [deployment example](../../../../docs/env.md#forward-auth) to loopback addresses. Its connection to the API comes from `127.0.0.2`, the peer trusted by the disposable API. Caddy trusts the fixture CA for the Authelia connection. CI runs both proxy variants. Installed native applications have separate acceptance checks.
