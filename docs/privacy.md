# Privacy: Who the Apps Talk To

Taskies talks only to the servers a person connects. The web app, the desktop and Android apps, and the API send no request to anyone else: no web fonts, no CDN scripts, no analytics, no tracking, no crash reports, no update checks.

## Allowed Destinations

| Client | Talks to |
| --- | --- |
| Web app | The host that serves it (its own files and WebAssembly), and the servers the person adds in the app |
| Desktop and Android apps | Nothing until the person adds a server; the app's files are inside the app |
| Local MCP bridge (`taskies-mcp`) | Only the Taskies server it signed in to, and the system's secret store on the device |
| API | Postgres, and what its operator configures: S3 storage, the SMTP server for email sign-in, the OpenID Connect provider |

Servers a person adds in the app:

- a Taskies API account (sync, attachments, sign-in),
- a CalDAV server (their own calendar server),
- an AI provider for the AI helper (Anthropic, OpenAI, or an OpenAI-compatible server such as Ollama), only once they set it up with their own key.

Links to the source code and docs (Settings > About, the CalDAV help) open in the person's browser only when tapped.

## How It Is Enforced

- **Content Security Policy.** The browser build carries a policy (`apps/web/rsbuild.config.ts`): scripts, styles, fonts, images, media, and workers load from the app's own origin only, nothing is framed, and only requests (`connect-src`) may reach other hosts, because the servers a person adds can be anywhere. The Tauri apps use the stricter policy in `tauri.conf.json` of each app (`apps/desktop`, `apps/apk`, `apps/ios`): the web view reaches only the app itself, and every outbound request goes through the app to a server the person added.
- **System fonts.** The UI uses the device's own fonts; no font is downloaded.
- **Android.** The web view's Safe Browsing lookups and usage metrics are off, and no app data goes to a cloud backup (`AndroidManifest.xml`, `res/xml/data_extraction_rules.xml`). Tasks move to a new phone through sync or a backup file ([backup.md](./backup.md)).
- **API docs.** The API serves its OpenAPI document at `/doc` but no Swagger UI page, which would load from a CDN ([openapi.md](./openapi.md)).
- **CI check.** `pnpm egress` (part of `make lint`, `scripts/check-egress.mjs`) fails when app code names a host outside its short list (this device, placeholders, XML namespaces, the AI provider preset, S3, links to GitHub), or when a manifest adds an analytics, tracking, or crash reporting library.

## Adding a Destination

A new outbound host needs a reason a person would agree with: a server they connect themselves. Add it to the list in `scripts/check-egress.mjs` with that reason, and to this page.
