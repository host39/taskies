# MCP

Issues #13 and #64. An AI client such as Claude can read and manage a person's tasks through MCP. MCP is an app of its own, `taskies-mcp` (`apps/mcp`), not part of the API: it runs the tools of `taskies-tools` on **its own copy** of an account's records, which it pulls through `POST /api/v1/sync` like any other client ([sync.md](./sync.md)), and writes back as sync changes, so every change gets a `seq` and reaches the devices. It never reads the database or links `taskies-core`. The desktop app serves the same tools on its local records ("Desktop" below).

| Transport | Runs | Accounts |
| --- | --- | --- |
| [stdio](#stdio) | On the person's device, started by the AI client | Every account; the way for accounts with end-to-end encryption |
| [HTTP](#http) | Hosted beside the API, for AI clients that need a URL | Accounts without end-to-end encryption only |

End-to-end encryption ([e2ee.md](./e2ee.md)): a hosted MCP could read an encrypted account only with the account's data key, which would put the key on the server and defeat the encryption. So for an encrypted account the stdio transport on the person's device (or the desktop app's AI apps setting) is the path, and the HTTP transport answers every tool call with "Your data is end-to-end encrypted, so this server cannot read it."

## Shared Code

The tools and the JSON-RPC messages live in `taskies-tools` (`packages/tools`), pure Rust that builds for WebAssembly, so every app runs the same tools on the records it holds; nothing reimplements them:

| Item | Does |
| --- | --- |
| `taskies_tools::call` | Runs a tool on the caller's records with the clock and an id source; returns the output and the writes (`Put`), or `None` for an unknown tool |
| `taskies_tools::tools` | The tools with their input schemas |
| `taskies_tools::encrypted` | True when the records hold a keyring with end-to-end encryption on |
| `taskies_tools::rpc::handle` | Answers one JSON-RPC message (`initialize`, `ping`, `tools/list`, notifications, errors); a `tools/call` comes back as `Step::Call` for the caller to run |
| `taskies_tools::rpc::answer` | The response to a tool call: a result, a result with `isError`, or a JSON-RPC error |

In `taskies-mcp`, `sync::run` pulls what is new after the cached cursor, runs the tool, and pushes each `Put` with the `seq` the record had when read as `base`, in batches of 500; a refused change (another device was faster) keeps the server's copy, and the answer names it. Records stay in memory and are never written to disk; tools never write attachments or keyrings. Text from the server reaches the model only as one short line (a refused change, an error), so an untrusted server cannot instruct the model that reads the tasks.

Protocol: MCP `2025-11-25`, `2025-06-18` and `2025-03-26` (negotiated in `initialize`). The server answers `initialize`, `ping`, `tools/list` and `tools/call`. The `2026-07-28` revision of the spec drops the `initialize` handshake; clients that speak it fall back to the earlier flow when the server does not know the revision.

## Tools

Dates are `YYYY-MM-DD`, optionally with a time (`YYYY-MM-DDTHH:MM`). The tools know no user time zone, so tools that depend on "today" take `utcOffsetMinutes` (default 0, UTC). Results carry a readable text and `structuredContent` (JSON). A failed rule (an invalid date, an unknown id) comes back as a result with `isError: true` and a human-readable message; an unknown tool or a malformed request is a JSON-RPC error.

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

## Stdio

`taskies-mcp serve` is a small program an AI client starts on the person's device, like any local MCP server. It serves every Taskies account, with or without end-to-end encryption.

```sh
cargo build --release -p taskies-mcp          # target/release/taskies-mcp
taskies-mcp login --server https://tasks.example.com
```

`login` asks for the username and password and signs in over OPAQUE with rsauth's Rust client, so the password never leaves the device (or takes a pasted session token with `--token`, for accounts that sign in with OpenID Connect or email, or that need a second sign-in step), then, when the account has a key vault, for the encryption passphrase (or a recovery key with `--recovery`). It prints the client configuration:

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
| `http` | The [HTTP](#http) transport, for a server operator |

`--profile NAME` before the command keeps several accounts apart (`default` otherwise).

How it works:

- **Everything runs here.** The bridge answers `initialize`, `ping` and `tools/list` itself and runs every tool call on the device; nothing the client sends goes to the server as it is. Before each tool call it reads the account's vault (`GET /api/auth/vault`).
- **An account without encryption:** the records are pulled and pushed in the clear. A server that reports a vault for it is refused with "this device is locked" until `taskies-mcp login` unlocks it.
- **An encrypted account** (one this device unlocked once; it stays marked after `lock`): pulled envelopes are opened with the data key, and every write is sealed under the vault's key id before it leaves, so the server keeps seeing ciphertext only. Records that are not envelopes of the vault's key are left out (the answer says how many). While locked, a tool call is refused on the device.
- **Keys.** The vault is unlocked with rsauth's client (`rsauth::vault::unlock`), which checks the vault's seal, including slots moved from the old keyring. The session token, the data key and the highest vault epoch seen are kept in the system's secret store: Keychain on macOS, Credential Manager on Windows, Secret Service on Linux. Machines without one (a headless server) set `TASKIES_MCP_STORE=file`, which keeps them in `taskies-mcp/<profile>.json` in the user's configuration folder, readable by the owner only (written through a new temporary file, in a folder only the owner can open); that file holds the key in the clear, like the desktop app's local store. Secrets are read from the terminal without echo and never printed or logged.
- **Key checks.** When the vault's key id differs from the device's key, or the server says there is no vault, the bridge stops with a message and sends nothing, so a server cannot switch the device to plaintext or another key. Only a device that holds the key can turn encryption off, so `login` and `unlock` refuse a server that reports no vault for an account this device knew as encrypted, until the person runs them with `--encryption-off` and types `OFF` (after turning encryption off in the Taskies app). At sign-in, `rsauth::vault::unlock` checks the vault's seal, and a vault older than the highest epoch seen for its key is refused. The sync API itself accepts only envelopes of the vault's key id for an encrypted account.
- **Old keyrings.** Slots moved from the keyring of before the vault unlock with their old passphrase and recovery key (`taskies_crypto::legacy`). An account still on that keyring alone is moved to the vault by the Taskies apps: open one of them once before using the bridge.
- **Network.** It talks only to the server in the profile, over HTTPS (plain HTTP only for `localhost`), with rustls on aws-lc-rs (hybrid post-quantum key exchange X25519MLKEM768 first) and Mozilla's root certificates.

The bridge has the same powers as the person's session: an AI client that runs it can read and change every task. Lock it when it is not in use, and sign out on devices you no longer trust.

## HTTP

`taskies-mcp http` serves the same tools over MCP's Streamable HTTP for AI clients that need a URL. It is a separate process beside the API (the API image ships the binary; [deployment-container.md](./deployment-container.md#mcp)) and talks to the API as a sync client with **each caller's own session token**; it holds no account of its own.

| Item | Value |
| --- | --- |
| URL | `POST /mcp` on the address it listens on, behind the reverse proxy (for example `https://mcp.tasks.example.com/mcp`) |
| Transport | MCP Streamable HTTP, one JSON-RPC message (or a batch of at most 20) per POST, answered with one JSON object |
| Auth | `Authorization: Bearer <rsauth session token>`; `401` without one, or for a tool call when the API refuses it |
| Other methods | `405`: there is no GET stream and no session, so a request never depends on an earlier one |
| Origin | A request with an `Origin` header is refused (`403`) unless the origin is listed, so web pages cannot reach it through a person's browser |

Notifications (`notifications/initialized`) get `202`.

| Option | Environment | Default |
| --- | --- | --- |
| `--server URL` | `TASKIES_MCP_SERVER` | Required: the API's base URL |
| `--listen ADDRESS` | `TASKIES_MCP_LISTEN` | `127.0.0.1:3100` |
| `--allow-http` | `TASKIES_MCP_ALLOW_HTTP=true` | Off: plain `http://` only to `localhost`; on, also to an API on a private network |
| `--origin ORIGIN` (repeatable) | `TASKIES_MCP_ORIGINS` (comma-separated) | None |

Each tool call first reads the caller's vault from the API (`GET /api/auth/vault`), so a revoked session never reads a cache, and an account with a vault gets the end-to-end encryption answer. The records of each session stay in memory, keyed by the SHA-256 of its token, for at most 256 sessions at a time; a later call pulls only what changed.

### Connecting a Client

1. Get a session token: sign in to the Taskies web app and copy it, or run `taskies-mcp login` on a device. Password sign-in is OPAQUE (`POST /api/auth/opaque/login/start`, then `/finish`, [sync.md](./sync.md#authentication)), so a plain HTTP call with the password no longer works.
2. Add the server to the client with that token as a bearer header.

Claude Code:

```sh
claude mcp add --transport http taskies https://mcp.tasks.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

Any client that takes a JSON config (the field names differ a little between clients):

```json
{
  "mcpServers": {
    "taskies": {
      "type": "http",
      "url": "https://mcp.tasks.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

A quick check with curl:

```sh
curl -s https://mcp.tasks.example.com/mcp \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A token is a normal rsauth session: it expires with the session and signing out revokes it, so treat it like a password. Connectors that only offer OAuth (Claude.ai and ChatGPT custom connectors) cannot connect yet.

## OAuth

MCP's authorization flow (OAuth 2.1 with discovery and dynamic client registration) needs an authorization server. rsauth has none, and rsauth is used as it is for now, so the HTTP transport takes bearer tokens only. OAuth for MCP needs changes in rsauth and is deferred until rsauth gets them.

## Desktop

The Linux desktop app (`apps/dap`) serves the same tools to AI apps on the same computer, against the records on the device: local-only projects, CalDAV accounts, and accounts with end-to-end encryption on (the app holds them decrypted). It is off until the person turns on **Settings > AI apps**; the choice is kept on that device only.

- **Server.** `apps/dap/src/mcp.rs` listens on `127.0.0.1` at a random port with a random 32 byte token, and writes both to `mcp.json` in the app's data folder (`~/.local/share/app.taskies/`, mode 0600). It takes only `POST /mcp` with `Authorization: Bearer <token>`, refuses any request with an `Origin` header (so web pages cannot reach it) and any `Host` other than `127.0.0.1` or `localhost`, and compares the token in constant time. Turning AI apps off stops the server and removes the file.
- **Stdio bridge.** Most clients start a command: `taskies --mcp` reads `mcp.json` and relays JSON-RPC lines from stdin to the running app. Settings shows the client configuration with the path of the installed binary (the AppImage file for AppImages); Taskies must be running.
- **Tools.** Each request goes to the web view as an `mcp-request` event. The web app (`apps/web/src/mcp.ts`) runs `taskies-tools` as WebAssembly (`@taskies/wasm/tools`, a module of its own), stores the writes as one undoable step labelled "Changed by an AI app" that syncs like any edit, and answers with the `mcp_reply` command. A request waits at most 60 seconds.

Claude Desktop configuration, as Settings shows it:

```json
{ "mcpServers": { "taskies": { "command": "/usr/bin/taskies", "args": ["--mcp"] } } }
```

## Not Yet

Sections, projects and labels cannot be created or changed, and reminders, time entries and saved filters have no tools. Resources (today, upcoming), scopes (read-only tokens), a confirmation setting for deletes and an action log from the issue are still open. Accounts with end-to-end encryption on ([e2ee.md](./e2ee.md)) cannot be read by the HTTP transport, by design (use the stdio transport or the desktop app's AI apps setting).
