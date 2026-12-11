# Tasks

The roadmap: what is still open, then what is done. Issue numbers are GitHub issues in host39/taskies.

## Open

| Issue | Title | Left to do |
| --- | --- | --- |
| #2 | Polished UI and UX (web, desktop and mobile) | Ongoing focus. Follow-ups from #53: a "Complete all" action and a softer checkbox for parents with open subtasks |
| #4 | Multiple sync backends and multiple instances of each | EteSync, DecSync CC and WebDAV backends; CalDAV project rename and recolour (PROPPATCH); sync credentials in the system keychain |
| #7 | Notifications and reminders on phone and desktop | Windows and macOS app builds (notifications there without buttons); optional location reminders |
| #13 | MCP for all backends and features | OAuth for cloud MCP clients; tools for projects, sections, labels, reminders, time entries and saved filters; resources; read-only scopes; a delete confirmation setting and an action log; server-side CalDAV, EteSync and WebDAV ([docs/mcp.md](./docs/mcp.md)) |
| #15 | Optional Authelia sign-in | Forward-auth mode for the web behind a reverse proxy; AI clients signing in to the server MCP through Authelia (needs MCP OAuth from #13) |
| | End-to-end encryption and sign-in | A vault slot opened by the sign-in password (OPAQUE export key) and OPAQUE setup key rotation, both waiting on rsauth #12; the Argon2 passphrase stretch in a Web Worker instead of the main thread ([docs/e2ee.md](./docs/e2ee.md)) |
| | Server checks on synced records | The API checks only the shape of plaintext pushes; run the domain rules there too (follow-up from #64) |

## Not Yet Tested on Real Devices or Servers

These are built and pass CI, but nobody has tried them on a real phone, desktop, browser or server yet:

- Alarm-style reminders that ring until dismissed (#65) and the Android back button (#52)
- Sign-in with Authelia from the desktop and phone apps (#81)
- OPAQUE sign-in in its Web Worker, two-step sign-in and passkey sign-in in a real browser against a real server (#82, #84, #86, #90, #95)
- Security key unlock in the Windows and Android apps (#99)
- Picking a backup folder and scheduled backups in the background on Android (#87)

## Done

| Issue | Title |
| --- | --- |
| #1 | Project scaffolding from the RustInit template |
| #3 | Calendar view (week, month and year) |
| #5 | Taskies API in Rust with optional E2EE, Postgres, attachments and MCP |
| #6 | Recurring tasks that move to their next date when completed |
| #8 | Configurable defaults for new tasks |
| #9 | Android home screen widgets (task list and quick add) |
| #10 | Fully offline without a backend (IndexedDB on web, SQLite in the apps) |
| #11 | Backup and restore as a ZIP with optional encryption |
| #12 | Filtering, sorting, grouping, saved filters and search |
| #14 | In-app AI helper with your own provider |
| #16 | Board view |
| #17 | Time tracking |
| #47 | End-to-end encryption vault from rsauth |
| #52 | Android back button goes back instead of exiting |
| #53 | Parents can't be completed while subtasks are open |
| #54 | Scheduled backups: encrypted server backups and app backups |
| #55 | rsauth self-signup approval and recovery emails |
| #56 | Square task checkboxes |
| #57 | Brand kit and logo |
| #62 | Rose logo in the README |
| #63 | One app folder per platform (`apps/dap`, `apps/apk`, `apps/ios`) |
| #64 | All data on the client; MCP as its own app |
| #65 | Reminders that ring like an alarm |
| #80 | No backward compatibility before 1.0; code cleanup |
| #87 | App backups to a picked folder, Android background runs |

## Dropped

| Issue | Title | Why |
| --- | --- | --- |
| #59 | Notion import and two-way sync | Too much effort for now |
