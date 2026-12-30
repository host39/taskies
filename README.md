<!-- markdownlint-disable MD033 MD041 -->

<div align="center">

<img src="docs/brand/logo/svg/taskies-icon.svg" width="88" height="88" alt="" />

# Taskies

[![CI](https://github.com/host39/taskies/actions/workflows/code-quality.yml/badge.svg)](https://github.com/host39/taskies/actions/workflows/code-quality.yml)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/license-PolyForm%20Noncommercial-E8344E)](LICENSE)
![Platforms: Web, Linux, Android](https://img.shields.io/badge/platforms-Web%20%7C%20Linux%20%7C%20Android-E8344E)

</div>

**A self-hosted todo list application.** Plan your day on the web, on Linux and on Android, fully offline, and sync through your own server when you want to.

<p align="center">
  <img src="docs/images/hero.webp" alt="Taskies on desktop and phone: the upcoming week and today's tasks" width="900">
</p>

## Features

- **Tasks your way**: projects, sections, subtasks and labels; quick add; task defaults; undo for every change.
- **Repeats that behave**: daily, weekly on chosen days, monthly on the last Friday, after completion, with an end date or a count.
- **Many views**: today, upcoming, filters with a short query language, saved filters, search, sorting and grouping, a board, and calendars for the week, month and year.
- **Reminders**: complete or snooze from the notification, start on login, exact alarms on Android, and a tray timer on Linux.
- **Android widgets**: a task list and quick add on the home screen.
- **Time tracking**: start a timer on a task and keep the time it took.
- **Your data stays yours**: backup and restore as a ZIP of readable JSON with optional encryption, and optional end-to-end encryption on the server.
- **Sign in your way**: password, OpenID Connect (for example Authelia), or an email code or link.
- **Optional AI**: an in-app helper with your own Anthropic, OpenAI or self-hosted model, which asks before deleting or changing many tasks.
- **AI assistants**: a built-in MCP server lets assistants read and add tasks for you, through the `taskies-mcp` server. In [Copilot](https://github.com/host39/copilot) they run as a plugin on your own device.
- **Private by design**: the apps talk only to the servers you connect. No web fonts, CDNs, analytics or crash reporting ([privacy](docs/privacy.md)).

## Get Started

**Just using it?** Get the Linux app (`.deb` or AppImage) or the Android APK from the [releases page](https://github.com/host39/taskies/releases), and start adding tasks. You can connect to a server later.

See [Verifying Release Downloads](docs/release-verification.md) for checksums and build provenance.

**Hosting a server?** The container serves the web app and API together. Install the [build prerequisites](docs/dev.md#prerequisites), including Make, then build from the repository root:

```bash
make tools
pnpm install --frozen-lockfile
make wasm
pnpm --filter @taskies/web build
docker build -f apps/api/Dockerfile -t taskies-api .
```

For a disposable smoke test of the image, run `bash scripts/test-container.sh taskies-api`. It starts its own PostgreSQL container and checks readiness and the web home page.

For your server, follow the [container run instructions](docs/deployment-container.md#run) with `digest=taskies-api`. They cover creating the PostgreSQL database, filling in the production environment sample, running migrations and starting the combined image. Use `AUTH_PUBLIC_URL` for the public address and `AUTH_SETUP_TOKEN` to create the first administrator.

**Working on the code?** `make setup` and then `make dev` start Postgres, the API on port 3000 and the web app on port 4000. See [docs/dev.md](docs/dev.md).

<h2 align="center">Documentation</h2>

<table align="center">
  <tr><th>Need</th><th>Read</th></tr>
  <tr><td>Product idea and architecture</td><td><a href="docs/IDEA.md">docs/IDEA.md</a>, <a href="docs/ARCHITECTURE.md">docs/ARCHITECTURE.md</a></td></tr>
  <tr><td>Development setup and code layout</td><td><a href="docs/dev.md">docs/dev.md</a></td></tr>
  <tr><td>Settings</td><td><a href="docs/env.md">docs/env.md</a></td></tr>
  <tr><td>Data on the server and what encryption covers</td><td><a href="docs/server-data.md">docs/server-data.md</a></td></tr>
  <tr><td>Hosting in a container</td><td><a href="docs/deployment-container.md">docs/deployment-container.md</a></td></tr>
  <tr><td>Sync with Taskies, CalDAV and EteSync servers</td><td><a href="docs/sync.md">docs/sync.md</a></td></tr>
  <tr><td>End-to-end encryption</td><td><a href="docs/e2ee.md">docs/e2ee.md</a></td></tr>
  <tr><td>Backup format</td><td><a href="docs/backup.md">docs/backup.md</a></td></tr>
  <tr><td>Recurring tasks, defaults and quick add, filters</td><td><a href="docs/recurrence.md">docs/recurrence.md</a>, <a href="docs/defaults.md">docs/defaults.md</a>, <a href="docs/filters.md">docs/filters.md</a></td></tr>
  <tr><td>Reminders and Android widgets</td><td><a href="docs/reminders.md">docs/reminders.md</a>, <a href="docs/widgets.md">docs/widgets.md</a></td></tr>
  <tr><td>MCP server and the AI helper</td><td><a href="docs/mcp.md">docs/mcp.md</a>, <a href="docs/assistant.md">docs/assistant.md</a></td></tr>
  <tr><td>Taskies in Copilot</td><td><a href="docs/copilot.md">docs/copilot.md</a></td></tr>
  <tr><td>HTTP API</td><td><a href="docs/openapi.md">docs/openapi.md</a></td></tr>
  <tr><td>Who the apps talk to</td><td><a href="docs/privacy.md">docs/privacy.md</a></td></tr>
  <tr><td>Brand, logo and app design</td><td><a href="docs/brand/README.md">docs/brand/README.md</a>, <a href="docs/design.md">docs/design.md</a></td></tr>
  <tr><td>Architecture decisions</td><td><a href="docs/adr">docs/adr</a></td></tr>
  <tr><td>Roadmap</td><td><a href="https://github.com/host39/taskies/issues">GitHub issues</a></td></tr>
</table>

## License

Taskies is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE).

- **Free for noncommercial use.** Use it, self-host it, change it and share it for personal, family, hobby, study and research use.
- **Commercial use needs permission.** For example running it as a paid service, bundling it into a commercial product, or using it inside a business. Ask for a commercial license by opening an issue at <https://github.com/host39/taskies/issues>.

When you share copies or changed versions, include the license and the `Required Notice` line at the top of [LICENSE](LICENSE).

See [BRANDING.md](BRANDING.md) for logo and icon reuse, including in forks.
