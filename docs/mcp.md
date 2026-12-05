# MCP

Issue #13. The Taskies API serves a remote MCP endpoint, so an AI client such as Claude can read and manage a user's tasks. The desktop app serves the same tools for data the server cannot see ("Desktop" below); OAuth comes later.

## Endpoint

| Item | Value |
| --- | --- |
| URL | `POST /api/mcp` (for example `https://tasks.example.com/api/mcp`) |
| Transport | MCP Streamable HTTP, one JSON-RPC message per POST, answered with one JSON object |
| Protocol versions | `2025-11-25`, `2025-06-18`, `2025-03-26` (negotiated in `initialize`) |
| Auth | `Authorization: Bearer <rsauth session token>` |
| Other methods | `405`: there is no GET stream and no session, so a request never depends on an earlier one |

Notifications (`notifications/initialized`) get `202`. The endpoint answers `initialize`, `ping`, `tools/list` and `tools/call`. The `2026-07-28` revision of the spec drops the `initialize` handshake; clients that speak it fall back to the earlier flow when the server does not know the revision.

The endpoint is in `apps/api/src/routes/mcp.rs` and only handles HTTP (status codes, the `mcp-protocol-version` header, batches). The tools and the JSON-RPC messages live in `taskies-tools` (`packages/tools`), pure Rust that builds for WebAssembly, so the desktop app can run the same tools on the records it holds locally:

| Item | Does |
| --- | --- |
| `taskies_tools::call` | Runs a tool on the caller's records with the clock and an id source; returns the output and the writes (`Put`), or `None` for an unknown tool |
| `taskies_tools::tools` | The tools with their input schemas |
| `taskies_tools::encrypted` | True when the records hold a keyring with end-to-end encryption on |
| `taskies_tools::rpc::handle` | Answers one JSON-RPC message (`initialize`, `ping`, `tools/list`, notifications, errors); a `tools/call` comes back as `Step::Call` for the caller to run |
| `taskies_tools::rpc::answer` | The response to a tool call: a result, a result with `isError`, or a JSON-RPC error |

On the server, `McpService` in `taskies-core` loads the caller's records through `SyncService`, runs the tool, and writes each `Put` back through `SyncService` with the `seq` the record had when read as `base`, so each change gets a `seq` and reaches every device on its next sync. Tools never reach another user's records.

## Connecting a Client

1. Get a session token: `POST /api/auth/login` with the username and password returns `data.token`.
2. Add the server to the client with that token as a bearer header.

Claude Code:

```sh
claude mcp add --transport http taskies https://tasks.example.com/api/mcp \
  --header "Authorization: Bearer <token>"
```

Any client that takes a JSON config (the field names differ a little between clients):

```json
{
  "mcpServers": {
    "taskies": {
      "type": "http",
      "url": "https://tasks.example.com/api/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

A quick check with curl:

```sh
curl -s https://tasks.example.com/api/mcp \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A token is a normal rsauth session: it expires with the session and signing out revokes it, so treat it like a password. Connectors that only offer OAuth (Claude.ai and ChatGPT custom connectors) cannot connect yet.

## OAuth

MCP's authorization flow (OAuth 2.1 with discovery and dynamic client registration) needs an authorization server. rsauth has none, and rsauth is used as it is for now, so the endpoint takes bearer tokens only. OAuth for MCP needs changes in rsauth and is deferred until rsauth gets them.

## Tools

Dates are `YYYY-MM-DD`, optionally with a time (`YYYY-MM-DDTHH:MM`). The server has no user time zone, so tools that depend on "today" take `utcOffsetMinutes` (default 0, UTC). Results carry a readable text and `structuredContent` (JSON). A failed rule (an invalid date, an unknown id) comes back as a result with `isError: true` and a human-readable message; an unknown tool or a malformed request is a JSON-RPC error.

| Tool | Does |
| --- | --- |
| `list_projects` | Projects with their sections |
| `list_labels` | Labels |
| `search_tasks` | `query` (the [filter language](./filters.md)) and/or `text` (words in title, notes, labels), `limit` |
| `get_task` | One task with its subtasks, project and label names |
| `add_task` | `text` with quick-add syntax, plus `notes`, `projectId`, `sectionId`, `parentId`, `due`, `priority`, `labels` |
| `update_task` | Any field; `null` clears `due`, `start`, `estimateMinutes`, `recurrence`; moving with `projectId`, `sectionId`, `parentId` |
| `complete_task` | Domain completion; `forever` ends a repeating task |
| `reopen_task` | Reopens a task and its completed parents |
| `delete_task` | Deletes a task and its subtasks |
| `get_today` | Open tasks due today or earlier |
| `get_upcoming` | Open tasks due in the next `days` days (default 7) |
| `get_overdue` | Open tasks due before today |

Rules the tools follow:

- **Defaults.** `add_task` resolves the new task with `taskies_domain::defaults::resolve`: typed fields, then quick-add syntax, then project defaults, then the user's global defaults (the synced `settings` record), then the app's own ([defaults](./defaults.md)). A label that does not exist yet is created. An account that has no Inbox yet gets one (id `inbox`, as the apps use).
- **Recurring tasks.** `complete_task` moves a repeating task to its next date and keeps it open; it is never deleted, copied or crossed out ([recurrence](./recurrence.md)). Repeats after completion count from the day in the caller's `utcOffsetMinutes`.
- **Conflicts.** Writes use the `seq` read a moment earlier as `base`; if a device changed the record in between, the later change wins as in [sync](./sync.md).

## Desktop

The Linux desktop app (`apps/native`) serves the same tools to AI apps on the same computer, against the records on the device: local-only projects, CalDAV accounts, and accounts with end-to-end encryption on (the app holds them decrypted). It is off until the person turns on **Settings > AI apps**; the choice is kept on that device only.

- **Server.** `apps/native/src-tauri/src/mcp.rs` listens on `127.0.0.1` at a random port with a random 32 byte token, and writes both to `mcp.json` in the app's data folder (`~/.local/share/app.taskies/`, mode 0600). It takes only `POST /mcp` with `Authorization: Bearer <token>`, refuses any request with an `Origin` header (so web pages cannot reach it) and any `Host` other than `127.0.0.1` or `localhost`, and compares the token in constant time. Turning AI apps off stops the server and removes the file.
- **Stdio bridge.** Most clients start a command: `taskies-native --mcp` reads `mcp.json` and relays JSON-RPC lines from stdin to the running app. Settings shows the client configuration with the path of the installed binary (the AppImage file for AppImages); Taskies must be running.
- **Tools.** Each request goes to the web view as an `mcp-request` event. The web app (`apps/web/src/mcp.ts`) runs `taskies-tools` as WebAssembly (`@taskies/wasm/tools`, a module of its own), stores the writes as one undoable step labelled "Changed by an AI app" that syncs like any edit, and answers with the `mcp_reply` command. A request waits at most 60 seconds.

Claude Desktop configuration, as Settings shows it:

```json
{ "mcpServers": { "taskies": { "command": "/usr/bin/taskies-native", "args": ["--mcp"] } } }
```

## Not Yet

Sections, projects and labels cannot be created or changed, and reminders, time entries and saved filters have no tools. Resources (today, upcoming), scopes (read-only tokens), a confirmation setting for deletes and an action log from the issue are still open. Accounts with end-to-end encryption on ([e2ee.md](./e2ee.md)) cannot be read by the server endpoint, by design (use the desktop app's AI apps setting): every tool answers "Your data is end-to-end encrypted, so the server cannot read it."
