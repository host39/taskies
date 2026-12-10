---
paths:
  - "apps/**"
  - "packages/**"
  - "scripts/check-egress.mjs"
  - "**/package.json"
  - "**/Cargo.toml"
---

# No Third-Party Requests

The owner's standing rule: every Taskies client (web app, desktop app, Android APK) and the API talk only to the servers a person or operator connects. The app serves everything itself. See [docs/privacy.md](../../docs/privacy.md).

## Never Add

- Web fonts or icon fonts from a CDN (Google Fonts, Font Awesome, Bunny Fonts). Use system fonts or a font file bundled in the repo.
- Scripts, styles, or images from a CDN (jsDelivr, unpkg, cdnjs). Install the package and bundle it, or leave the feature out.
- Analytics, tracking, telemetry, A/B testing, or crash reporting (Sentry, PostHog, Firebase, Google Analytics, Plausible, and the like), even when it is "anonymous" or off by default.
- Update checks, version pings, remote config, or feature flags fetched from a server the person did not add.
- Link previews, favicons, avatars (Gravatar), or embeds that fetch from other hosts.
- Android or desktop platform features that report to a vendor: keep the web view's Safe Browsing and metrics off, and app data out of cloud backups.

## Allowed

- The app's own origin and its bundled files.
- Servers the person adds in the app: a Taskies API account, a CalDAV server, the AI provider they set up.
- Services the API operator configures: Postgres, S3 storage, SMTP, the OpenID Connect provider.
- Plain links that open in the person's browser only when tapped (source code, docs).

## Before Adding a Host or Dependency

1. Ask: does a person or operator connect this server themselves? If not, do not add it.
2. If yes, add the host to `ALLOWED` in `scripts/check-egress.mjs` with the reason, and a line to `docs/privacy.md`.
3. Keep the Content Security Policies tight: `apps/web/rsbuild.config.ts` (browser) and `apps/desktop`, `apps/apk`, and `apps/ios` `tauri.conf.json` (Tauri apps). Never add a third-party host to `script-src`, `style-src`, `font-src`, `img-src`, or `frame-src`.
4. Run `pnpm egress` (also part of `make lint`); it fails on unknown hosts in app code and on tracking libraries in manifests.
