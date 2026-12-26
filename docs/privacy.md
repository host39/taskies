# Privacy: Who the Apps Talk To

Taskies talks only to the servers a person connects. The web app, the desktop and Android apps, and the API send no request to anyone else: no web fonts, no CDN scripts, no analytics, no tracking, no crash reports, no update checks.

## Allowed Destinations

| Client | Talks to |
| --- | --- |
| Web app | The host that serves it (its own files and WebAssembly), and the servers the person adds in the app |
| Desktop and Android apps | Nothing until the person adds a server; the app's files are inside the app |
| MCP server (`taskies-mcp`) | Only the Taskies server it signs in to (stdio: the profile's server and the system's secret store on the device; HTTP: the API at `--server`, and the OpenID Connect provider that API names while someone signs in with it). Its sign-in page loads nothing from another host |
| [Plugin for Copilot](./copilot.md) | Only the Taskies server whose address the person enters in Copilot. Copilot refuses every other host |
| API | Postgres, and what its operator configures: S3 storage, the SMTP server for sign-in, recovery, and signup mail, the OpenID Connect provider |

Servers a person adds in the app:

- a Taskies API account (sync, attachments, sign-in),
- an explicitly paired Habits API for [optional app links](integrations.md),
- a CalDAV server (their own calendar server),
- an EteSync server (the hosted service or their own Etebase server),
- an AI provider for the AI helper (Anthropic, OpenAI, or an OpenAI-compatible server such as Ollama), when a Taskies server administrator enables the helper and the user sends a message. The Taskies server relays the conversation and tool results to the configured provider and keeps the provider key on the server.

Links to the source code and docs (Settings > About, the CalDAV and EteSync help) open in the person's browser only when tapped.

## Taskies Account Data

Taskies seals synced records and files before sending them. By default, the account permits the server to open them for supported work. Choose **Only My Devices** in account settings to restrict who can open them. Metadata such as record IDs, versions and sharing membership remains visible to the server. An integration you use can receive the data it needs, such as a question and selected tasks sent to your configured AI provider. See [Data on the Server](./server-data.md).

## How It Is Enforced

- **Content Security Policy.** The browser build carries a policy (`apps/web/rsbuild.config.ts`): scripts, styles, fonts, images, media, and workers load from the app's own origin only, nothing is framed, and only requests (`connect-src`) may reach other hosts, because the servers a person adds can be anywhere. The Tauri apps use the stricter policy in `tauri.conf.json` of each app (`apps/dca`, `apps/apk`): the web view reaches only the app itself, and every outbound request goes through the app to a server the person added.
- **System fonts.** The UI uses the device's own fonts; no font is downloaded.
- **Android.** The web view's Safe Browsing lookups and usage metrics are off, and app data is excluded from cloud backups and Android device transfer (`AndroidManifest.xml`, `res/xml/data_extraction_rules.xml`). Tasks move to a new phone through sync or a backup file ([backup.md](./backup.md)).
- **Security keys on Android.** Unlocking encryption with a security key or passkey goes through Android's Credential Manager only when the person taps "Use security key" or "Add security key" ([e2ee.md](./e2ee.md#android-app)). The system checks the server's Digital Asset Links (Google Play services fetches `/.well-known/assetlinks.json` of the server the person added) and hands the request to the passkey provider the person chose or to a security key; the app itself sends nothing anywhere, and the key's output stays on the phone.
- **API docs.** In local development the API serves its OpenAPI document at `/doc` and a Swagger UI page at `/ui`, compiled into the server, so the page loads nothing from another host. Published builds carry neither ([openapi.md](./openapi.md)).
- **CI check.** `pnpm egress` (part of `make check`, `scripts/check-egress.mjs`) fails when app code names a host outside its short list (this device, placeholders, XML namespaces, the AI provider preset, S3, links to GitHub), or when a manifest adds an analytics, tracking, or crash reporting library.

## Transport Security

Every TLS client that Taskies runs prefers the hybrid post-quantum key exchange X25519MLKEM768 (X25519 with ML-KEM-768), so that traffic recorded today stays safe from decryption by a future quantum computer, as long as the other side offers it too. Each one falls back to X25519, P-256, or P-384 for servers that do not offer it yet.

| Client | Connection |
| --- | --- |
| API | Postgres (with `DB_SSL`), S3 storage, the SMTP server (rsauth's mailer, `lettre`) |
| MCP server (`taskies-mcp`) | The Taskies server it signs in to, and over HTTP that server's OpenID Connect provider |
| Desktop and Android apps | Every server the person adds (the HTTP plugin's reqwest) |

All of them run on rustls's aws-lc-rs provider with its `prefer-post-quantum` feature; ring has no ML-KEM. The API, the one-shot `migrate` and `seed` binaries, the MCP bridge, and the Tauri apps install that provider as the process default at startup, and the S3, Postgres, and MCP clients also pass it explicitly. Tests start local TLS servers that offer only X25519MLKEM768, or list X25519 first, and check that each client lands on X25519MLKEM768. RSAuth's OpenID Connect discovery and key fetches already use the same provider. Building aws-lc-rs needs a C compiler ([dev.md](./dev.md#prerequisites)).

The other side of each connection decides too. For operators:

- **Inbound HTTPS** to the API and the web app ends at the reverse proxy, not at the API. Configure it to offer X25519MLKEM768: Caddy 2.10 or later does by default, nginx does with OpenSSL 3.5 or later (`ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;`).
- **Postgres** agrees on the hybrid group only when the server is built with OpenSSL 3.5 or later; older servers fall back to X25519.
- **S3 and SMTP** use whatever their providers offer; the API offers X25519MLKEM768 first.

## Adding a Destination

A new outbound host needs a reason a person would agree with: a server they connect themselves. Add it to the list in `scripts/check-egress.mjs` with that reason, and to this page.
