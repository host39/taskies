# Changelog

All notable changes to Taskies are recorded here. Until `1.0.0`, versions change only when the owner asks for one.

## [Unreleased]

### Added

- **Unlock end-to-end encryption with the sign-in password** ([e2ee.md](./docs/e2ee.md#password-slot), rsauth ADR-016): Settings, Accounts, End-to-end encryption, "Unlock with my password" adds a `password` slot to the key vault, wrapped under a key from OPAQUE's export key, which the server never sees. After a password sign-in, a locked device unlocks with it at once, without a passphrase prompt; the unlock screen also offers "Use my sign-in password". The export key moves from the OPAQUE worker to the page with each finish, is used once and zeroed, and is never sent, logged, or stored. A vault never consists of password slots only (the app and rsauth refuse it), so another way to unlock stays. A slot made stale by a password change on a locked device, a recovery reset, or an administrator's enrollment is reported on the unlock screen and in Settings, with "Replace password unlock" once the device is unlocked another way; the recovery screens warn about it. Needs password sign-in and `AUTH_VAULT=true` on the server.
- **Change password** in Settings, Accounts for Taskies accounts with password sign-in ([sync.md](./docs/sync.md#authentication)): OPAQUE on the device (`POST /api/auth/opaque/password/start` and `/finish`), with a step-up where two-step sign-in asks for it. Right after it, the vault's password slot is wrapped again with the new password's export key.
- Security keys and passkeys unlock end-to-end encryption in the Android and Windows apps ([e2ee.md](./docs/e2ee.md#where-keys-work), which records which web views have WebAuthn and PRF today). The Android app runs the ceremonies through Credential Manager (a new `credentials` plugin, `androidx.credentials` 1.6.0) for the server's hostname, so a passkey added in the browser on the API's host unlocks the app too; the Windows app uses WebView2's WebAuthn for its own hostname. The Linux, macOS, and iOS apps, whose web views have no usable WebAuthn, now say so in Settings and on the unlock screen and point to the browser, the passphrase, or a recovery key. Upgrade notes: for the Android app, set `ANDROID_CERT_FINGERPRINTS` (and `ANDROID_PACKAGE` for a rebuilt app) so the API serves `/.well-known/assetlinks.json`, and route that path of the host to the API ([env.md](./docs/env.md#android-app)).
- Passkey sign-in in the browser ([sync.md](./docs/sync.md#authentication), [env.md](./docs/env.md#passkey-sign-in), rsauth ADR-015): with `passkey` in `AUTH_METHODS`, the sign-in screen offers "Sign in with a passkey" and passkeys in the username field's autofill (conditional mediation), for a session without a username, password, or second step. Settings, Accounts registers one with "Use it to sign in (passkey)" when adding a security key, and marks such keys. Not in the desktop and phone apps, whose web views lack WebAuthn. Upgrade notes: `passkey` needs `AUTH_MFA=true` and `AUTH_MFA_WEBAUTHN=true`; run `make migrate`. Existing security keys stay second factors; remove and add one again to sign in with it.
- OpenID Connect sign-in (Authelia) in the desktop, Android, and iOS apps: the provider opens in the system browser and returns to the app through a loopback listener on desktop and the API's page `/api/oidc/app` with the app link `app.taskies:/oidc` on phones ([sync.md](./docs/sync.md#openid-connect-in-the-apps)). Operators: add `http://127.0.0.1/callback` and `https://<api>/api/oidc/app` to the client's redirect URIs ([env.md](./docs/env.md#openid-connect)).
- The Taskies brand kit ([docs/brand](./docs/brand/README.md)): a new logo (a short list whose first item is done, with square bullets), the wordmark, colour, type, spacing and component guide, and a downloadable `taskies-brand-kit.zip`. `node scripts/brand/build.mjs` draws every logo file and app icon from one geometry.
- Security keys and passkeys unlock end-to-end encryption in the browser ([e2ee.md](./docs/e2ee.md#security-keys)): "Add security key" in an account's encryption settings, and "Use security key" on the unlock screen. Keys use the WebAuthn PRF extension, are bound to the page's hostname, and are confirmed with a second touch before they are saved; keys without PRF are refused. The secret a key returns never leaves the device.
- Self-signup with administrator approval ([#55](https://github.com/host39/taskies/issues/55), [env.md](./docs/env.md#signup-approval)): right after a sign-up that waits for approval, the app asks for an address and a note and sends them to the administrators, who get Approve and Reject links to the new `/auth/signup` page. The page shows the request and decides only when the button is pressed, signed in as an administrator in the app's settings.
- Password recovery by email ([env.md](./docs/env.md#password-recovery)): "Forgot password?" mails a code and a link (the new `/auth/recover` page), and the new password is registered over OPAQUE, so the server never sees it.

- Two-step sign-in in Settings, Accounts ([sync.md](./docs/sync.md#authentication)): for each signed-in Taskies account on a server with two-factor authentication, a switch shows whether it is on; add an authenticator app (a QR code drawn on the device, from the `qrcode` crate in `@taskies/wasm/crypto`, and the setup key as text), add and remove security keys or passkeys (in the browser, where the server offers them), make new recovery codes shown once with Copy and Download, and turn it off. Changes ask for a code or a key, and step the session up first where the server asks for it.
- The second sign-in step of rsauth's two-factor authentication ([sync.md](./docs/sync.md#authentication)): after a password or an email code or link, an account with a factor enters a code from its authenticator app, a recovery code, or uses a security key (in the browser), instead of getting "This account needs a second sign-in step, which this app does not offer yet." An account whose role requires a factor and has none sets up an authenticator app on the spot (setup key and an `otpauth://` link). Wrong codes show the server's message and a lockout keeps the button off for its wait.

### Changed

- **One baseline database migration** (#80): the Taskies migrations are squashed into `20261204231128_baseline`. Upgrade notes: there is no upgrade path from an existing database. Recreate it (`make clean`, then `make setup`; in production a new database) and sync devices again.
- **Only the current formats are read** (#80): backups of another format version are refused instead of upgraded, and a CalDAV `RRULE` with the non-standard `FROM=COMPLETION` part is kept as an unsupported rule instead of setting "repeat after completion".
- rsauth is pinned to `2e487c5` (vault password slots, ADR-016; its `auth` migrations squashed into one baseline; passkey sign-in and the administrator reset of second factors, ADR-015; vault security keys, ADR-012; OPAQUE as the only password protocol, ADR-011). Vault security key slots carry a sealed relying party id (`rpId`). The app reads `methods` of `GET /api/auth/setup` and `pending` of an account as required, as rsauth's contracts now do.
- **Mail goes through rsauth's SMTP mailer** ([env.md](./docs/env.md#mail)); the API's own `lettre` mailer is gone. Upgrade notes: rename `SMTP_URL` to `AUTH_SMTP_URL`, `SMTP_FROM` to `AUTH_SMTP_FROM`, and `AUTH_EMAIL_PRODUCT_NAME` to `AUTH_PRODUCT_NAME`; `SMTP_LOG_MESSAGES` is gone. In development the mail goes to the Mailpit catcher that `docker compose` now starts (<http://localhost:8025>): copy the new mail lines into an existing `apps/api/.env.local` from the sample. `AUTH_SMTP_LOG` and `AUTH_SMTP_ALLOW_PLAIN` work only in `local`.
- **Password sign-in is OPAQUE only** ([sync.md](./docs/sync.md#authentication), [env.md](./docs/env.md#passwords)): the password never leaves the device. The web app (and so the desktop and Android apps) signs in and signs up through rsauth's OPAQUE client, compiled into the on-demand `@taskies/wasm/crypto` module, and `taskies-mcp login` uses the same client natively. The routes are `POST /api/auth/opaque/{login,register}/start` and `/finish`; the classic `POST /api/auth/login`, `/api/auth/register`, and `/api/auth/password` that sent the password are gone, with no fallback. Upgrade notes: there is no migration path. rsauth's migrations drop the stored password hashes, so every password account must be enrolled again with OPAQUE (an administrator's enrollment token, `POST /api/admin/users/{id}/enroll`) or registered anew; OpenID Connect and email accounts are unaffected. Operators must set `AUTH_OPAQUE_SETUP` while `password` is in `AUTH_METHODS` (generate it once with `cargo run -p rsauth --example opaque-setup` in an rsauth checkout, keep it in the secret store, the same on every instance; the API does not start without it), and copy it into an existing `apps/api/.env.local` from the sample. `AUTH_PASSWORD_PROTOCOL` no longer exists. The Bruno collection gets its signed-in account from `cargo run -p taskies-api --example opaque-session`, which `make test-bruno` runs.
- Every TLS client prefers the hybrid post-quantum key exchange X25519MLKEM768, with X25519, P-256, and P-384 as fallbacks: the API's connections to Postgres, S3 storage, and the SMTP server, the local MCP bridge, and the desktop and Android apps' requests to the servers a person adds ([privacy.md](./docs/privacy.md#transport-security)). They run on rustls's aws-lc-rs provider instead of ring, so building Taskies now needs a C compiler ([dev.md](./docs/dev.md#prerequisites)). Operators: let the reverse proxy offer X25519MLKEM768 for inbound HTTPS (Caddy 2.10 or later, nginx with OpenSSL 3.5 or later), and run Postgres on OpenSSL 3.5 or later to agree on it.
- New app icons on every platform (web favicon and manifest, Linux, Windows, macOS, Android adaptive and themed icons, iOS), and the logo in the sidebar and sign-in pages, which follows the chosen accent colour.
- OPAQUE password work (sign-in, sign-up, setting a password after recovery or an invitation) runs in a dedicated Web Worker, so the page no longer freezes for the half second of Argon2id. The password goes to the worker once and only the messages for the server come back; the worker ends with the flow. The Tauri apps' Content Security Policy names `worker-src 'self'`.
- The default accent is now Taskies Rose (`#E8344E`), a cool pink-red of its own; priority colours are tuned to match. The setting keeps its stored name, so existing choices carry over.

- The apps talk only to the servers a person connects ([privacy.md](./docs/privacy.md)): the browser build carries a Content Security Policy, the Android web view sends nothing to Safe Browsing or Google metrics and app data stays out of cloud backups, and `pnpm egress` in `make lint` rejects third-party hosts and tracking libraries.

- The Tauri apps are split per platform ([#63](https://github.com/host39/taskies/issues/63)): `apps/dap`, `apps/apk`, and `apps/ios` are thin shells with their configuration at the folder root (no `src-tauri`), sharing the store and its commands in `packages/native`. The desktop binary is now `taskies` (was `taskies-native`): update the command in AI app configurations (`taskies --mcp`), and turn Start on login off and on again once. The Android app keeps its identifier, so it updates in place.

- MCP is its own app ([#64](https://github.com/host39/taskies/issues/64), [mcp.md](./docs/mcp.md)): `taskies-mcp` runs the tools on its own copy of the records, which it pulls and pushes through `POST /api/v1/sync` like any other client, for accounts with and without end-to-end encryption. Besides stdio it now has an HTTP transport (`taskies-mcp http`, `POST /mcp`) to host beside the API for AI clients that need a URL; it cannot read accounts with end-to-end encryption. Operators who used `/api/mcp`: run `taskies-mcp http` (in the API image) and point the AI clients' URL at it ([deployment-container.md](./docs/deployment-container.md#mcp)).
- The client keeps all of an account's data and runs lists, search, filters, sorting and paging on the device; the server only syncs records. The docs say so, and nothing on the server searches or pages.

### Fixed

- A sync change whose text held the NUL character (U+0000) failed the whole request with a server error, as Postgres cannot store it. The API now rejects that change alone. It also rejects ids with control characters, `updatedAt` times outside 0 to the end of the year 9999 (a time far ahead would win every conflict), and negative `base` values ([sync.md](./docs/sync.md)).
- The MCP server answers an empty batch, or one of more than 20 messages, with a JSON-RPC Invalid Request error instead of running it.
- Unlocking, changing or turning off the key vault now also refuses an older copy of a vault this device knew (a server rolling back to an earlier set of slots), in the web and desktop apps and in `taskies-mcp`. Before, only syncs checked it.
- Turning encryption on again starts the new vault above the epoch of the account's earlier vault (rsauth's `GET /auth/vault/next`), so vault epochs never go back for an account. Devices (web, desktop, `taskies-mcp`) now keep the highest epoch seen per account, not per key, and refuse an older vault of any key as a rollback.

### Removed

- End-to-end encryption without the key vault ([#80](https://github.com/host39/taskies/issues/80), [e2ee.md](./docs/e2ee.md)): the keyring's passphrase and recovery wraps, moving a keyring into a vault and its `taskies/keyring/v1` slots, and the server's keyring rules. The vault alone decides whether an account is encrypted; the `keyring` record is now only the sealed "off" of the last key, which devices that hold the key need to accept that encryption was turned off. No data from before is carried over.
- The API's Swagger UI page (`/ui`), which loaded its assets from a CDN. The OpenAPI document stays at `/doc`.
- The API's MCP endpoint `POST /api/mcp`, its `encrypted_sync` tool and `McpService` in `taskies-core` ([#64](https://github.com/host39/taskies/issues/64)): MCP is served by `taskies-mcp`.
- The unused pagination and sort types of the template in `taskies-core` (`PaginatedResult`, `PaginationOptions`, `SortOptions`, `SortDirection`, `DEFAULT_PAGE_SIZE`, `DEFAULT_PAGE_OFFSET`).

### Upgrade Notes

- rsauth's `auth` migrations are squashed into its baseline `20261126170000_baseline`, followed by `20261218120000_add_vault_password_slots`; a database that applied an earlier `auth` migration fails `rsauth::migrate` and the API's startup check. As with the Taskies baseline above, there is no upgrade path: start from a new database (`make clean`, then `make setup`; in production a new database), then sync devices again.
- Update every app before anyone adds a password slot or a security key: older apps report such a vault as changed and stop syncing (fail closed).

## [0.1.0-alpha.1] - 2026-12-05

The first pre-release: the web app, the self-hosted API, the Linux desktop app, and the Android app. Expect rough edges and breaking changes before `1.0.0`.

### Added

- Tasks, subtasks, projects, sections and labels, with quick add, task defaults, and an undo for every change (#2, #8).
- Recurring tasks that move to their next date when completed (#6).
- Filters, sorting, grouping, saved filters and search (#12); calendar views for week, month and year (#3); a board view (#16); time tracking (#17).
- Works fully offline with no account: IndexedDB in the browser, SQLite in the apps (#10).
- Backup and restore as a ZIP of readable JSON and attachments, with optional encryption (#11).
- Sync with the Taskies API and with CalDAV servers, several accounts at once (#4), attachments in Postgres or S3, and optional end-to-end encryption for Taskies accounts (#5).
- Sign-in with a password, OpenID Connect (for example Authelia), or an email code or link, through rsauth (#15).
- MCP for AI apps: on the server, and in the desktop app for local, CalDAV and encrypted data (#13).
- An in-app AI helper with your own Anthropic, OpenAI or self-hosted model, which asks before deleting or changing many tasks (#14).
- Reminders with Complete and Snooze from the notification, start on login, and a tray timer on Linux; exact alarms on Android (#7).
- Android home screen widgets: a task list and quick add (#9).

### Builds

- Linux: `.deb` and AppImage.
- Android: a debug-signed APK for arm64 (`aarch64`). A release-signed build needs a signing key.
- iOS, Windows and macOS are not built yet; iOS only compiles in CI.

### Upgrade Notes

- First release: run the API migrations before starting the server (`make migrate`, or the `migrate` binary in production; see `docs/deployment-container.md`).
- The API needs `AUTH_EMAIL_SECRET` when email sign-in is enabled (`docs/env.md`).

[Unreleased]: https://github.com/host39/taskies/compare/v0.1.0-alpha.1...HEAD
[0.1.0-alpha.1]: https://github.com/host39/taskies/releases/tag/v0.1.0-alpha.1
