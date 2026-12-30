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

Set `AUTHELIA_TEST_MODE=hosted` to include hosted MCP as CI does. After the web sync, Chromium uses the same Authelia session to grant read-only access to a disposable OAuth client. The client verifies its loopback callback, exchanges the code with PKCE and calls `list_projects`. This mode requires Cargo and port 5489. The test starts the hosted router with the fixture CA as its only TLS trust anchor. Production MCP trust settings stay unchanged.

Set `AUTHELIA_TEST_MODE=multi` for the two-provider browser check. It starts a second Authelia instance at `https://127.0.0.3:5490` and a second Taskies API at `http://127.0.0.1:5489`. The providers use separate cookie hosts, public clients, signing keys and test identities. The APIs use separate disposable databases. Chromium connects both accounts in one profile, checks the displayed provider address before redirect, opens each account by name, and verifies the visible API address and identity against authenticated sync on that origin. It signs out and signs back into the first account, then verifies the second can still sync. The fixture observes response origins, paths and statuses.

## Installed Linux and Android

The [Installed Authelia workflow](../../../../.github/workflows/installed-authelia.yml) runs when its build fixture changes or on manual dispatch. Each job builds in a temporary source copy on a fresh hosted runner. It starts two pinned Authelia instances on HTTPS ports 16581 and 16583 with distinct users, cookie names, public clients and signing keys. The disposable APIs on ports 16580 and 16582 have separate databases. Each test checks the provider address, signed-in identity, sign-out and reconnection, then verifies each project reached only its own server.

- The Linux job installs a test .deb and registers `http://127.0.0.1/callback`. Chrome uses a private NSS database. The application chooses the actual loopback port.
- The Android job installs an x86-64 debug APK and its instrumentation APK. It registers each API's `/api/oidc/app` URI. The job adds the CA to the fresh Google APIs emulator's user certificate store, returns ADB to its normal user and reboots. Chrome follows the redirect and the app receives its deep link.
- The [test build](../../../../packages/native/tests/authelia/trust.sh) verifies the HTTP plugin archive against the native lockfile. Only in that temporary copy, the plugin adds the generated public CA for the two exact HTTPS origins and disables redirects on those clients. Hostname and certificate validation stay enabled. Only the disposable API processes receive `SSL_CERT_FILE`. The workflow publishes no packages, keys or profiles.

The [Linux](../../../dca/tests/installed/README.md#openid-connect) and [Android](../../../apk/tests/oidc/README.md) Dex checks still run with ordinary builds and local HTTP.

## Forward Auth

Set `AUTHELIA_TEST_MODE=forward` to check reverse-proxy sign-in. The test-only HTTPS proxy on port 5488 lets Authelia authenticate the browser, then verifies first-run setup, signing out of Taskies, and signing back in with the portal session. The Taskies bearer session is used for sync.

Add `AUTHELIA_TEST_PROXY=caddy` to run the same checks through a pinned Caddy image on a Linux Docker host with host networking. The fixture serves the built app and adapts the [deployment example](../../../../docs/env.md#forward-auth) to loopback addresses. Its connection to the API comes from `127.0.0.2`, the peer trusted by the disposable API. Caddy trusts the fixture CA for the Authelia connection. CI runs both proxy variants. Installed native applications have separate acceptance checks.
