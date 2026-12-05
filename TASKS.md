# Tasks

This is the current order of work. The step is the order of work, and the issue number is the original GitHub issue number.

| Step | Issue | Title | Notes | Status |
| --- | --- | --- | --- | --- |
| 1 | #1 | Initial project scaffolding for cross-platform task manager | Starts from the RustInit template; shared core in Rust | Done |
| 2 | #10 | Work fully offline without any backend (IndexedDB on web, SQLite on mobile and desktop) | Linux is the minimum desktop platform | Done |
| 3 | #11 | Backup and restore as a ZIP (readable JSON + attachments) with optional encryption | | Done |
| 4 | #12 | Robust filtering, sorting, grouping, saved filters and search | | Done |
| 5 | #2 | Polished UI and UX inspired by Todoist (web, desktop) and Todoist / Tasks.org (mobile) | Ongoing focus across all steps | Ongoing |
| 6 | #8 | Configurable defaults for new tasks (like Tasks.org task defaults) | | Done |
| 7 | #6 | Recurring tasks with the same behaviour as Tasks.org | | Done |
| 8 | #7 | Robust notification and reminder system for phone and desktop apps | | Done |
| 9 | #3 | Calendar view for tasks (week, month and year) | | Done |
| 10 | #9 | Android home screen widgets | | Done (task list and quick add) |
| 11 | #4 | Support multiple sync backends and multiple instances of each (Taskies API, CalDAV, EteSync, DAVx⁵, DecSync CC, WebDAV) | | Taskies API and CalDAV done; EteSync, DecSync CC and WebDAV open |
| 12 | #5 | Build our own Taskies backend API in Rust with optional E2EE, PostgreSQL/SQLite, attachments and MCP | Uses host39/rsauth | Done (Postgres; SQLite dropped) |
| 13 | #15 | Optional Authelia sign-in (OIDC, plus forward auth for the web) | After #5 | Done (OIDC and email sign-in) |
| 14 | #13 | MCP support for all backends and features (server MCP + desktop fallback) | After #5 | Done (server and desktop; OAuth open) |
| 15 | #14 | In-app AI helper with bring-your-own provider (Anthropic, OpenAI, self-hosted) | Uses the same tools as #13 | Done |
