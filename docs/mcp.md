# MCP

Issues #13 and #64. An AI client such as Claude can read and manage a person's tasks through MCP. MCP is an app of its own, `taskies-mcp` (`apps/mcp`), not part of the API: it runs the tools of `taskies-tools` on **its own copy** of an account's records, which it pulls through `POST /api/v1/sync` like any other client ([sync.md](./sync.md)), and writes back as sync changes, so every change gets a `seq` and reaches the devices. It never reads the database or links `taskies-core`.

| Transport | Runs | Accounts |
| --- | --- | --- |
| [stdio](#stdio) | On the person's device, started by the AI client | One account per profile |
| [HTTP](#http) | On any machine (beside the API, or apart from it, such as a Raspberry Pi), for AI clients that need a URL (Claude.ai and ChatGPT custom connectors, Claude Code) | Accounts the API can open, each with its own Taskies sign-in |

Copilot, host39's chat app, needs no MCP server: it runs the tools as a plugin on the person's device ([copilot.md](./copilot.md)).

Both transports open [encrypted records](./e2ee.md) in memory and seal each write before sending it to the API. With stdio, this happens on your device. With HTTP, it happens on the MCP host. Its operator can read the tasks of people who connect there. See [Trust](#trust) before choosing a host.

## Shared Code

The tools and the JSON-RPC messages live in `taskies-tools` (`packages/tools`), pure Rust that builds for WebAssembly, so every app runs the same tools on the records it holds; nothing reimplements them:

| Item | Does |
| --- | --- |
| `taskies_tools::call` | Runs a tool on the caller's records with the clock and an id source; returns the output and the writes (`Put`), or `None` for an unknown tool |
| `taskies_tools::tools` | The tools with their input schemas |
| `taskies_tools::rpc::handle` | Answers one JSON-RPC message (`initialize`, `ping`, `tools/list`, `resources/list`, notifications, errors); a `tools/call` or `resources/read` comes back as `Step::Call` for the caller to run |
| `taskies_tools::rpc::answer` | The response to a `Step::Call`: a tool result, a result with `isError`, resource contents, or a JSON-RPC error |
| `taskies_tools::rpc::list` | The tools as `tools/list` answers them, all or only those that change nothing |

What a client of the API needs around the tools lives in `taskies-client` (`packages/client`), which does no IO either: sign-in, the key vault, sealed records, shared lists and sync. `taskies-mcp` and the [plugin for Copilot](./copilot.md) (`apps/copilot`) bring the network, the clock and randomness to it (`Api`), so both follow the same rules.

`taskies_client::sync::run` pulls what is new after the cached cursor, runs the tool, and pushes each `Put` with the `seq` the record had when read as `base`, in batches of 500; a refused change (another device was faster) keeps the server's copy, and the answer names it. If a push response is lost or incomplete, the client pulls from the last known cursor to check the submitted record versions. It reports success if every write in the affected batch is confirmed. If any write cannot be confirmed, the tool says some or all changes may already be saved and asks the assistant to read the affected records before retrying. It never reruns a tool to recover from a lost push response. If the AI client misses the entire tool result, it should read the affected records before invoking the write again. Records stay in memory and are never written to disk; tools never write attachments. Text from the server reaches the model only as one short line (a refused change, an error), so an untrusted server cannot instruct the model that reads the tasks.

Protocol: MCP `2025-11-25`, `2025-06-18` and `2025-03-26` (negotiated in `initialize`). The server answers `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list` and `resources/read`. The `2026-07-28` revision of the spec drops the `initialize` handshake; clients that speak it fall back to the earlier flow when the server does not know the revision.

## Tools

Dates are `YYYY-MM-DD`, optionally with a time (`YYYY-MM-DDTHH:MM`). The tools know no user time zone, so tools that depend on "today" take `utcOffsetMinutes` (default 0, UTC). Results carry a readable text and `structuredContent` (JSON). A failed rule (an invalid date, an unknown id) comes back as a result with `isError: true` and a human-readable message; an unknown tool or a malformed request is a JSON-RPC error.

Text arguments can contain up to 2,000 characters, with separate limits of 100,000 characters for task notes and 1,000 characters for time-entry notes. Field-specific limits still apply.

| Tool | Does |
| --- | --- |
| `list_projects` | Projects with their sections |
| `list_labels` | Labels |
| `search_tasks` | `query` (the [filter language](./filters.md)) and/or `text` (words in title, notes, labels), `limit` |
| `get_task` | One task with its subtasks, project and label names |
| `add_task` | `text` with quick-add syntax, plus `notes`, `projectId`, `sectionId`, `parentId`, `due`, `priority`, `labels` |
| `update_task` | Any field; `null` clears `due`, `start`, `estimateMinutes`, `recurrence`; moving with `projectId`, `sectionId`, `parentId`; `reminders` and `reminderMode` replace the task's reminders |
| `update_tasks` | The same changes to up to 100 tasks (`ids`); nothing changes when one fails |
| `complete_task` | Domain completion; `forever` ends a repeating task; fails naming the open subtasks while any are open |
| `reopen_task` | Reopens a task and its completed parents |
| `delete_task` | Deletes a task and its subtasks, with their time entries and attachments |
| `add_project`, `update_project`, `delete_project` | Projects: name, color, parent, order. Deleting takes the sub-projects, sections and tasks with it; the Inbox stays |
| `add_section`, `update_section`, `delete_section` | Sections: name, order. Deleting takes the section's tasks with it |
| `add_label`, `update_label`, `delete_label` | Labels: unique names, colors. Deleting takes the label off every task |
| `list_filters`, `add_filter`, `update_filter`, `delete_filter` | Saved filters: name, query, color, favorite. Run one with `search_tasks` and its query |
| `list_time_entries`, `add_time_entry`, `delete_time_entry` | Tracked time, for every task or one (`taskId`), with the total; a new entry takes `start` with `end` or `minutes` |
| `start_timer`, `stop_timer` | Starts a timer on a task (others stop unless the user allows parallel timers) and stops one |
| `list_attachments` | Attached files' names, types and sizes, for every task or one; not their contents |
| `get_today` | Open tasks due today or earlier |
| `get_upcoming` | Open tasks due in the next `days` days (default 7) |
| `get_overdue` | Open tasks due before today |

Record text can come from shared-list members. Individual authors are unknown. Tool definitions set `openWorldHint`, and the instructions and results label record text as data. External clients control confirmation of actions.

Every `delete_*` tool carries `destructiveHint`, so clients ask the person before running it, and its description tells the model to confirm first. The read-only tools (`list_*`, `search_tasks`, `get_*`) carry `readOnlyHint`.

Resources, for clients that show them: `taskies://today`, `taskies://upcoming` (7 days) and `taskies://overdue`, read through `get_today`, `get_upcoming` and `get_overdue` in UTC, each as readable text and as JSON.

Rules the tools follow:

- **Defaults.** `add_task` resolves the new task with `taskies_domain::defaults::resolve`: typed fields, then quick-add syntax, then project defaults, then the user's global defaults (the synced `settings` record), then the app's own ([defaults](./defaults.md)). A label that does not exist yet is created. A remote tool needs a synced project. If there is no configured synced default, use `list_projects` and pass a `projectId` or type `#Project`. An explicit `sectionId` must exist in the chosen project.
- **Inbox.** The app's Inbox stays on the device. `taskies-mcp` never creates another Inbox on the server or adds tasks to it.
- **List names.** A typed `#Work` first prefers your own list among equally long matches. A typed `/Section` only searches someone else's list when you name that list or pass its `projectId`. If multiple lists still fit, `add_task` returns `projectChoices` with their IDs and names and changes nothing. Choose one and retry with its `projectId`.
- **Moving subtasks.** For `update_task` and `update_tasks`, pass `parentId: null` to move a subtask outside its parent’s project or section, or specify a parent in the destination. An incompatible parent stops the update and the original task keeps its placement. Its own subtasks follow when the move succeeds.
- **Recurring tasks.** `complete_task` moves a repeating task to its next date and keeps it open; it is never deleted, copied or crossed out ([recurrence](./recurrence.md)). Repeats after completion count from the day in the caller's `utcOffsetMinutes`.
- **Shared lists.** The tools see [encrypted lists](./e2ee.md#shared-lists) once the person joins them and confirms any required keys in an app. The client reads list keys together in one paged RSAuth round and asks for a list again only when its key needs another read. Once a complete sync has seen a replacement key, a changed record under the old key is refused and the verified copy is kept. Only the owner can delete a shared list. Project deletion is also refused if a sub-project belongs to someone else. The account's [role](./sync.md#shared-lists) still controls edits to individual tasks.
- **Conflicts.** Writes use the `seq` read a moment earlier as `base`; if a device changed the record in between, the later change wins as in [sync](./sync.md).

## Stdio

`taskies-mcp serve` is a small program an AI client starts on the person's device, like any local MCP server. It serves every Taskies account.

```sh
cargo build --release -p taskies-mcp          # target/release/taskies-mcp
taskies-mcp login --server https://tasks.example.com
```

`login` signs in with your username and password using OPAQUE. The password stays on your device. Use `--token` to paste a session token if you sign in with OpenID Connect or email, or if you need a second sign-in step. The first sign-in creates a vault and a sharing identity. If the server can open your account, there is no further prompt. With **Only My Devices**, you may need your passphrase or a recovery key (`--recovery`). The command prints the client configuration.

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
| `status` | Shows the server and whether the account is unlocked |
| `config` | Prints the client configuration |
| `serve` | The MCP server on stdin and stdout (the default); what the AI client runs |
| `http` | The [HTTP](#http) transport, for a server operator |

`--profile NAME` before the command keeps several accounts apart (`default` otherwise).

How it works:

- **Everything runs here.** The bridge answers `initialize`, `ping` and `tools/list` itself and runs every tool call on the device; nothing the client sends goes to the server as it is. Before each tool call it reads the account's vault (`GET /api/auth/vault`).
- **When the server can open your account**, the bridge asks it for the key at `POST /api/auth/vault/open` if needed. The API wraps the key for that request. RSAuth checks the returned key against the vault before opening records.
- **Only My Devices** requires a key on the device. While locked, the bridge refuses tool calls until you unlock. It skips records that fail authentication or validation and reports how many it skipped.
- **Keys.** The bridge keeps the session, data key and RSAuth vault memory in Keychain on macOS, Credential Manager on Windows or Secret Service on Linux. For a machine without a system secret store, `TASKIES_MCP_STORE=file` saves them in `taskies-mcp/<profile>.json` in your configuration folder. The file is readable only by its owner and contains an unencrypted key. Protect the device and its backups.
- **Key checks.** The bridge uses RSAuth’s `standing` before using a key. A profile that has seen **Only My Devices** needs proof of a later change. After a reset, a tool call cannot create a replacement vault.
- **Network.** It talks only to the server in the profile, over HTTPS (plain HTTP only for `localhost`), with rustls on aws-lc-rs (hybrid post-quantum key exchange X25519MLKEM768 first) and Mozilla's root certificates.

The bridge has the same powers as the person's session: an AI client that runs it can read and change every task. Lock it when it is not in use, and sign out on devices you no longer trust.

## HTTP

`taskies-mcp http` serves the same tools over MCP's Streamable HTTP for many people at once. It runs on any machine that reaches the API, and talks to the API only as a sync client with each person's own rsauth session; it holds no account of its own, no database, and nothing on disk. It is its own OAuth authorization server, so Claude.ai and ChatGPT custom connectors and Claude Code can add it by its URL alone.

| Item | Value |
| --- | --- |
| URL | `POST /mcp` at the public address (`--url`), for example `https://mcp.tasks.example.com/mcp`, behind a reverse proxy with TLS |
| Transport | MCP Streamable HTTP, one JSON-RPC message (or a batch of at most 20) per POST, answered with one JSON object |
| Auth | `Authorization: Bearer <access token>` from its own [sign-in](#sign-in); `401` with `WWW-Authenticate: Bearer resource_metadata="<url>/.well-known/oauth-protected-resource/mcp"` without a valid one |
| Other methods | `405`: there is no GET stream and no MCP session, so a request never depends on an earlier one |
| Origin | A request to `/mcp` with an `Origin` header is refused (`403`) unless the origin is listed, so web pages cannot reach it through a person's browser |
| Share | Each account can have 16 requests open, from all its AI clients together. One more gets `429` |

Notifications (`notifications/initialized`) get `202`.

| Option | Environment | Default |
| --- | --- | --- |
| `--server URL` | `TASKIES_MCP_SERVER` | Required: the API's base URL |
| `--app-url URL` | `TASKIES_MCP_APP_URL` | The `--server` address. The address people open Taskies at (the API's `AUTH_PUBLIC_URL`), when `--server` is an internal one. Sign-ins are made for it |
| `--url URL` | `TASKIES_MCP_URL` | Required: the address AI clients reach this server at, `https://` at the root of its host (`http://` only for `localhost`); the OAuth issuer |
| `--listen ADDRESS` | `TASKIES_MCP_LISTEN` | `127.0.0.1:3100` |
| `--allow-http` | `TASKIES_MCP_ALLOW_HTTP=true` | Off: plain `http://` to the API only on `localhost`; on, also to an API on a private network |
| `--origin ORIGIN` (repeatable) | `TASKIES_MCP_ORIGINS` (comma-separated) | None |
| Environment only | `TASKIES_MCP_TRUSTED_PROXIES` | None. Comma-separated IP addresses or CIDR ranges for reverse proxies that set `X-Forwarded-For` |
| Environment only | `TASKIES_MCP_LOG` | `taskies_mcp=info,warn` in HTTP mode and `warn` over stdio |

The HTTP listener accepts up to 1,024 connections and waits 10 seconds for headers. The request deadline is 60 seconds for sign-in and 180 seconds for MCP. Each visitor address has a budget of ten sign-in attempts, refilled over 15 minutes. A proxy setup needs [trusted addresses on both services](./deployment-container.md#mcp) so that other visitors keep their own budgets.

The hosted server runs one tool at a time, and accounts take turns. An account has one call in line for the tool, and its other calls wait behind that one. Every other account gets at most one turn before each of them. Each call reads up to 32 MiB of API response bodies in total, including vault, sharing and sync responses. This limits the input. Parsed records and the tool’s working copy use additional memory. A call releases the records and group keys on completion, cancellation or timeout. The next tool pulls again. The grant keeps the sharing revision and checked list ownership. For larger accounts, use the [stdio transport](#stdio).

For accounts the API can open, the connector requests a fresh key for each tool through `POST /api/auth/vault/open`. It checks the key against the vault and the connection’s original key ID, then drops the current and retired keys with the call. A reset, a different key ID or a switch to **Only My Devices** ends the connection at the next tool call or token refresh.

To measure a search over 10,000 encrypted tasks, run this test in isolation on Linux.

```sh
TASKIES_MCP_MEASURE=1 cargo test --locked -p taskies-api --lib routes::mcp::hosted_account_opening_cost -- --exact --nocapture
```

The test times the search request after sign-in and fixture setup. It reports resident memory before the request and peak process memory, both in KiB. These include the test API and its in-memory record store. The regular test uses 1,000 tasks.

A separate local measurement used ten in-memory API pages of 1,000 tasks with short titles, 5,070,142 response bytes in total. The median of three runs was 2.81 seconds for key handover, opening records, searching for the last title and releasing records. Median peak process memory was 36,964 KiB. This measured the Rust client and tool engine with simulated responses, excluding HTTP, database access and sign-in. Actual use depends on record size and hardware.

### Sign-In

MCP's authorization flow ([MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)): OAuth 2.1 with discovery, dynamic client registration and PKCE, served by `taskies-mcp` itself (`apps/mcp/src/oauth.rs`, `http.rs`). rsauth is used as it is.

| Route | Does |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` (and `/mcp` after it) | Protected resource metadata (RFC 9728): the resource `<url>/mcp` and its authorization server `<url>` |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414): `code` only, PKCE `S256` only, public clients only (`none`), the `iss` parameter (RFC 9207) |
| `POST /register` | Dynamic client registration (RFC 7591), open to every client. Redirect URIs must be `https`, or `http` on a loopback address (any port, RFC 8252); at most 5. The client id is the registration itself, encoded, so clients stay registered across restarts with nothing stored |
| `GET /authorize` | The sign-in page, after checking the client, the redirect URI, PKCE and `resource` (RFC 8707). Every refused request gets an error page, never a redirect, since anyone can register a client with any redirect URI |
| `POST /authorize` | The page's form: signs in and redirects (`303`) to the client with `code`, `state` and `iss`, or sends the browser to the [OpenID Connect](#openid-connect) provider |
| `GET /callback` | Checks the response from the OpenID Connect provider and the account’s access mode |
| `POST /token` | `authorization_code` with `code_verifier`, and `refresh_token`, which first checks the session with the API. Access tokens last an hour, and a grant holds one at a time; refresh tokens rotate on every use |

The sign-in page offers the configured OpenID Connect provider and username and password when available. It reads `GET /api/auth/setup` at most once a minute. It names the client and the redirect host, offers **Read Only** and explains who can read the data. The page has a hash-protected inline stylesheet, no scripts and no external content. Its content security policy blocks framing, and `X-Frame-Options: DENY` provides a second check.

The sign-in page sets the referrer policy to `same-origin` in HTML. This keeps the browser's `Origin` on form submissions even when a reverse proxy sets `Referrer-Policy: no-referrer`. The server refuses foreign and `null` origins.

To run the hosted sign-in check with Node 22 or newer and Chromium, use `cargo test --locked -p taskies-api --lib routes::mcp::hosted_mcp_chromium -- --ignored --exact`. Set `CHROME_BIN` if the executable is named differently. The check starts local servers and a temporary browser profile, checks that a device-only account gets local connector guidance, then signs in with a server-openable account and adds and finds a task.

On submit with a password `taskies-mcp`:

1. Signs in to the API over OPAQUE with rsauth's client (the key stretching runs on this machine, at most two sign-ins at a time; others wait up to 20 seconds, then get "busy, try again"). It keeps no device token, which would stand for everybody who signs in here, so an account that strangers locked waits here too. The result is a normal rsauth session, which the account's session list (`GET /api/auth/sessions`, Settings, Accounts) shows as `taskies-mcp (<client name>)`.
2. Reads the vault and sets up a missing one at first sign-in. If the account uses **Only My Devices**, it signs out the new session, shows how to use the local connector, and issues no code. The connector never uses an account’s password slot.
3. Keeps the session, key ID, access level and verified sharing metadata in memory. The authorization code is good for one exchange within 60 seconds. A grant holds no data keys.

A grant ends, and its tokens stop working at once, when:

- **The session is revoked or expires** in Taskies (signing it out, "Sign out other devices", a password change). Every tool call and every refresh first reads the account's vault with the session (`GET /api/auth/vault`), so the next one answers `401` (or `invalid_grant`) and the client starts the sign-in again.
- **A redeemed authorization code or rotated refresh token is presented again.** The server ends the grant, including its current tokens. A grant also needs a fresh sign-in after 1,024 refreshes to bound the credential history.
- **The vault changes.** If the key ID or access mode changes, the next tool call or token refresh ends the grant and signs the session out.
- **`taskies-mcp` restarts.** Grants live in memory only, so people sign in again.
- It is unused for 30 days, or the same account signs in an eleventh time (each account keeps its 10 most recently used grants). One server holds at most 1,024 grants across everyone; past that, the page says it is full. Up to 10 codes per account and 256 across the server can wait for exchange. An unused code expires after 60 seconds. The server checks every second for expired codes and idle grants and signs their sessions out.

An account that still waits for an administrator's approval is told so and not connected. Accounts whose password sign-in needs a second step (two-factor authentication), and accounts that sign in with email or a passkey only, cannot use the page yet. They use the [stdio](#stdio) transport with `--token` on their own device.

Writes follow the same rules as stdio. The connector seals every write under the account or group key. It skips unreadable records and never writes attachments. The hosted sign-in leaves OPAQUE setup rotation to the next sign-in in the Taskies app.

### OpenID Connect

When the API has `oidc` on ([env.md](./env.md#openid-connect)), the page offers "Sign in with Authelia" (the provider's `AUTH_OIDC_NAME`) with no setting here. Operators add one redirect URI to the client the web app uses: `<url>/callback`, for example `https://mcp.tasks.example.com/callback`. The second factor, if any, happens at the provider.

1. The button starts the authorization code flow with PKCE (`S256`), a `state` and a `nonce`, as that public client. The AI client's request waits in memory for at most 15 minutes under a random cookie of this browser (`HttpOnly`, `SameSite=Lax`, and `Secure` with the `__Host-` prefix over `https`).
2. `GET /callback` takes an answer only from the browser that holds the cookie, once, with the right `state` and issuer (`iss`, RFC 9207, required when the provider promises it). Without the cookie, someone could start a connection for their own AI client, send another person the provider's address, and receive that person's tasks.
3. `taskies-mcp` redeems the code at the provider and trades the ID token at `POST /api/auth/oidc/session`, where the API checks its signature, issuer, audience, expiry and nonce. Nothing of the provider's tokens is kept.
4. The connector checks the same vault policy as password sign-in. It immediately signs out a device-only account and directs the person to the local connector.

From there the connection is the same as after a password. The provider must be `https` (`http` only on this machine).

### Read Only

With **Read only** on the page, `tools/list` lists only the tools that never change data (`readOnlyHint`), and calling another one answers "This connection is read-only" as a tool error. The choice holds for the grant; connect again to change it. The stdio transport offers all tools. The in-app [AI Helper](./assistant.md) checks its list permissions and asks for approval before every change.

### Trust

The operator of a hosted connector can read the sign-in credentials you enter on its page and the records that it opens. The AI provider sees tool results. The Taskies API can open an account only while it has a server slot.

**Only My Devices requires the [local stdio connector](#stdio).** Run `taskies-mcp login` on your own device. The hosted connector refuses these accounts, including those with a password slot. Never enter a vault passphrase or recovery key on a hosted page.

Anyone can register a client, so the page shows where the code goes (the redirect host): a person who did not start the connection from their AI app should not sign in.

### Connecting a Client

Add `https://mcp.tasks.example.com/mcp` as a custom connector (Claude.ai: Settings, Connectors, Add custom connector; ChatGPT: Settings, Connectors, Create) and sign in on the page that opens. Claude Code:

```sh
claude mcp add --transport http taskies https://mcp.tasks.example.com/mcp
```

then `/mcp` in Claude Code to sign in.

## Not Yet

Attachment contents cannot be read, projects cannot be archived, and resources read in UTC. A confirmation by the server itself for deletes and large changes (MCP elicitation needs a server-sent event stream, which the HTTP transport does not keep) and an action log are still open; deletes rely on the client's confirmation of `destructiveHint`. The sign-in page offers no second sign-in step after a password and no email or passkey sign-in.
