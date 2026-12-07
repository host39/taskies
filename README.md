<!-- markdownlint-disable MD033 MD041 -->

<p align="center"><img src="docs/brand/logo/icon.svg" width="88" height="88" alt=""></p>

<h1 align="center">Taskies</h1>

<p align="center">
  <strong>A self-hosted todo list application. Private, offline first, and yours.</strong>
</p>

<p align="center">
  <a href="https://github.com/host39/taskies/actions/workflows/code-quality.yml"><img src="https://github.com/host39/taskies/actions/workflows/code-quality.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-E8344E" alt="License: PolyForm Noncommercial"></a>
  <img src="https://img.shields.io/badge/platforms-Web%20%7C%20Linux%20%7C%20Android-E8344E" alt="Platforms: Web, Linux, Android">
</p>

Taskies is a todo list that you run yourself. It works in the browser, on Linux and on Android, fully offline with no account. When you want your tasks on every device, point it at your own Taskies server or any CalDAV server you already use. Nothing is sent anywhere else: no ads, no tracking, no paid tier.

## How It Works

1. **Start right away, no account.** Open the app in a browser, on Linux or on Android. Tasks, projects and settings stay on that device.
2. **Add tasks the way you think.** Type "Pay rent every month on the 1st p1" and Taskies fills in the date, the repeat and the priority for you.
3. **Get it done.** Reminders ring on your phone and desktop. Completing a recurring task moves it to its next date, so it never gets lost or crossed out.
4. **Connect a server when you want to sync.** Sign in to a Taskies server that you or a friend hosts, or add a CalDAV account. Several accounts can sit side by side, and Taskies accounts can be end-to-end encrypted.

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
- **AI assistants**: a built-in MCP server lets assistants read and add tasks for you, on the server or locally on the desktop.
- **Private by design**: the apps talk only to the servers you connect. No web fonts, CDNs, analytics or crash reporting ([privacy](docs/privacy.md)).

## Get Started

**Just using it?** Get the Linux app (`.deb` or AppImage) or the Android APK from the [releases page](https://github.com/host39/taskies/releases), and start adding tasks. You can connect to a server later.

**Hosting a server?** Build and run the API container, then serve the web app next to it:

```bash
docker build -f apps/api/Dockerfile -t taskies-api .
docker run --rm --env-file api.env taskies-api migrate
docker run -d --env-file api.env -p 3000:3000 taskies-api
```

The first account signs up with the setup token from `AUTH_SETUP_TOKEN` and becomes the administrator. Sign-in methods, email, attachments and every other setting are in [docs/env.md](docs/env.md). The [container guide](docs/deployment-container.md) covers health checks and storage, and [AWS Lambda](docs/deployment-lambda.md) is an option too.

**Working on the code?** `make setup` and then `make dev` start Postgres, the API on port 3000 and the web app on port 4000. See [docs/dev.md](docs/dev.md).

## Documentation

| Need | Read |
| --- | --- |
| Development setup and code layout | [docs/dev.md](docs/dev.md) |
| Settings | [docs/env.md](docs/env.md) |
| Hosting in a container or on AWS Lambda | [docs/deployment-container.md](docs/deployment-container.md), [docs/deployment-lambda.md](docs/deployment-lambda.md) |
| Sync with Taskies and CalDAV servers | [docs/sync.md](docs/sync.md) |
| End-to-end encryption | [docs/e2ee.md](docs/e2ee.md) |
| Backup format | [docs/backup.md](docs/backup.md) |
| Recurring tasks, defaults and quick add, filters | [docs/recurrence.md](docs/recurrence.md), [docs/defaults.md](docs/defaults.md), [docs/filters.md](docs/filters.md) |
| Reminders and Android widgets | [docs/reminders.md](docs/reminders.md), [docs/widgets.md](docs/widgets.md) |
| MCP server and the AI helper | [docs/mcp.md](docs/mcp.md), [docs/assistant.md](docs/assistant.md) |
| HTTP API | [docs/openapi.md](docs/openapi.md) |
| Who the apps talk to | [docs/privacy.md](docs/privacy.md) |
| Brand and logo | [docs/brand/README.md](docs/brand/README.md) |
| Architecture decisions | [docs/adr](docs/adr) |
| Roadmap | [TASKS.md](TASKS.md) |

## License

Taskies is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE.md).

- **Free for noncommercial use.** Use it, self-host it, change it and share it for personal, family, hobby, study and research use.
- **Commercial use needs permission.** For example running it as a paid service, bundling it into a commercial product, or using it inside a business. Ask for a commercial license by opening an issue at <https://github.com/host39/taskies/issues>.

When you share copies or changed versions, include the license and the `Required Notice` line at the top of [LICENSE.md](LICENSE.md).
