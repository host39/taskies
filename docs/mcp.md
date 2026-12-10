# MCP

Issue #13. The Taskies API serves a remote MCP endpoint, so an AI client such as Claude can read and manage a user's tasks. For accounts with end-to-end encryption, the local bridge `taskies-mcp` ("Local Bridge" below) and the desktop app ("Desktop") serve the same tools on the person's device; OAuth comes later.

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
| `complete_task` | Domain completion; `forever` ends a repeating task; fails naming the open subtasks while any are open |
| `reopen_task` | Reopens a task and its completed parents |
| `delete_task` | Deletes a task and its subtasks |
| `get_today` | Open tasks due today or earlier |
| `get_upcoming` | Open tasks due in the next `days` days (default 7) |
| `get_overdue` | Open tasks due before today |

Rules the tools follow:

- **Defaults.** `add_task` resolves the new task with `taskies_domain::defaults::resolve`: typed fields, then quick-add syntax, then project defaults, then the user's global defaults (the synced `settings` record), then the app's own ([defaults](./defaults.md)). A label that does not exist yet is created. An account that has no Inbox yet gets one (id `inbox`, as the apps use).
- **Recurring tasks.** `complete_task` moves a repeating task to its next date and keeps it open; it is never deleted, copied or crossed out ([recurrence](./recurrence.md)). Repeats after completion count from the day in the caller's `utcOffsetMinutes`.
- **Conflicts.** Writes use the `seq` read a moment earlier as `base`; if a device changed the record in between, the later change wins as in [sync](./sync.md).

## Local Bridge

`taskies-mcp` (`apps/mcp`) is a small program an AI client starts on the person's device, like any local MCP server. It serves the same tools for every Taskies account, and it is how an account with end-to-end encryption ([e2ee.md](./e2ee.md)) works with AI clients without the desktop app: the tools run on the device, on records it decrypts there, and every write is encrypted before it leaves. The server keeps seeing ciphertext only.

```sh
cargo build --release -p taskies-mcp          # target/release/taskies-mcp
taskies-mcp login --server https://tasks.example.com
```

`login` asks for the username and password (or a pasted session token with `--token`, for accounts that sign in with OpenID Connect or email), then, when the account has a key vault, for the encryption passphrase (or a recovery key with `--recovery`). It prints the client configuration:

```json
{ "mcpServers": { "taskies": { "command": "/usr/local/bin/taskies-mcp", "args": ["serve"] } } }
```

With Claude Code: `claude mcp add taskies -- /usr/local/bin/taskies-mcp serve`.

| Command | Does |
| --- | --- |
| `login --server URL [--username NAME] [--token] [--recovery]` | Signs in and unlocks the vault |
| `unlock [--recovery]` | Unlocks again with the saved session |
| `lock` | Forgets the data key on this device and keeps the session |
| `logout` | Ends the session on the server and forgets everything |
| `status` | Shows the server and whether the account is encrypted, unlocked or locked |
| `config` | Prints the client configuration |
| `serve` | The MCP server on stdin and stdout (the default); what the AI client runs |

`--profile NAME` before the command keeps several accounts apart (`default` otherwise).

How it works:

- **Keys.** The vault is unlocked with rsauth's client (`rsauth::vault::unlock`), which checks the vault's seal, including slots moved from the old keyring. The session token, the data key and the highest vault epoch seen are kept in the system's secret store: Keychain on macOS, Credential Manager on Windows, Secret Service on Linux. Machines without one (a headless server) set `TASKIES_MCP_STORE=file`, which keeps them in `taskies-mcp/<profile>.json` in the user's configuration folder, readable by the owner only (written through a new temporary file, in a folder only the owner can open); that file holds the key in the clear, like the desktop app's local store. Secrets are read from the terminal without echo and never printed or logged.
- **An account without encryption:** every message goes to the server's `POST /api/mcp` unchanged, with the profile's token, so it works exactly as with the server endpoint. A tool call the server refuses as encrypted is answered with "this device is locked".
- **An encrypted account** (one this device unlocked once; it stays marked after `lock`): nothing the client sends goes to the server. The bridge answers `initialize`, `ping` and `tools/list` itself and runs tool calls here (`taskies_tools::call`, the same code as the server's), since the tools read and write the content of tasks, which the server cannot see. While locked, a tool call is refused on the device. Text from the server reaches the model only as one short line (a refused change, an error), so an untrusted server cannot instruct the model that reads the decrypted tasks.
- **Records.** The server's `encrypted_sync` tool (below) returns the records as stored, envelopes included: all of them on the first call, then only the changes. The bridge opens each envelope with the data key, so search and filters run on the device. Records that are not envelopes of the vault's key are left out (the answer says how many). Writes are sealed as envelopes with the `seq` read as `base` and go back through the same tool in batches of 500; a refused change (another device was faster) keeps the server's copy, and the answer names it. Decrypted records stay in memory and are never written to disk; tools never write attachments or keyrings.
- **Key checks.** Every `encrypted_sync` answer carries the vault's key id. When it differs from the device's key, or says there is no vault, the bridge stops with a message and sends nothing, so a server cannot switch the device to plaintext or another key. Only a device that holds the key can turn encryption off, so `login` and `unlock` refuse a server that reports no vault for an account this device knew as encrypted, until the person runs them with `--encryption-off` and types `OFF` (after turning encryption off in the Taskies app). At sign-in, `rsauth::vault::unlock` checks the vault's seal, and a vault older than the highest epoch seen for its key is refused. A client cannot call `encrypted_sync` through the bridge.
- **Old keyrings.** Slots moved from the keyring of before the vault unlock with their old passphrase and recovery key (`taskies_crypto::legacy`). An account still on that keyring alone is moved to the vault by the Taskies apps: open one of them once before using the bridge.
- **Network.** It talks only to the server in the profile, over HTTPS (plain HTTP only for `localhost`), with rustls on aws-lc-rs (hybrid post-quantum key exchange X25519MLKEM768 first) and Mozilla's root certificates.

The bridge has the same powers as the person's session: an AI client that runs it can read and change every task. Lock it when it is not in use, and sign out on devices you no longer trust.

### `encrypted_sync`

A tool of the server's endpoint for the local bridge, not listed by `tools/list` (a model cannot use ciphertext). Arguments are the body of `POST /api/v1/sync` (`cursor`, `push`, [sync.md](./sync.md)); `structuredContent` is its answer plus `kid`, the key id of the caller's vault. For an account without a vault it answers `{ "kid": null }` and reads or writes nothing. The same rules apply as for the sync API: with a vault, only envelopes of its key id are accepted.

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

Sections, projects and labels cannot be created or changed, and reminders, time entries and saved filters have no tools. Resources (today, upcoming), scopes (read-only tokens), a confirmation setting for deletes and an action log from the issue are still open. Accounts with end-to-end encryption on ([e2ee.md](./e2ee.md)) cannot be read by the server endpoint, by design (use the local bridge or the desktop app's AI apps setting): every tool answers "Your data is end-to-end encrypted, so the server cannot read it."
