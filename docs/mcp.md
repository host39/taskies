# MCP

Issues #13 and #64. An AI client such as Claude can read and manage a person's tasks through MCP. MCP is an app of its own, `taskies-mcp` (`apps/mcp`), not part of the API: it runs the tools of `taskies-tools` on **its own copy** of an account's records, which it pulls through `POST /api/v1/sync` like any other client ([sync.md](./sync.md)), and writes back as sync changes, so every change gets a `seq` and reaches the devices. It never reads the database or links `taskies-core`.

| Transport | Runs | Accounts |
| --- | --- | --- |
| [stdio](#stdio) | On the person's device, started by the AI client | One account per profile, with or without end-to-end encryption |
| [HTTP](#http) | On any machine (beside the API, or apart from it, such as a Raspberry Pi), for AI clients that need a URL (Claude.ai and ChatGPT custom connectors, Claude Code) | Many people at once, each signed in with their own Taskies account, with or without end-to-end encryption |

Copilot, host39's chat app, needs no MCP server: it runs the tools as a plugin on the person's device ([copilot.md](./copilot.md)).

End-to-end encryption ([e2ee.md](./e2ee.md)): both transports open the records with the account's data key and seal every write before it leaves, so the API server keeps seeing ciphertext only. The machine that runs `taskies-mcp` holds the data key while someone is connected: on stdio that is the person's own device; over HTTP it is the MCP server, whose operator can therefore read the tasks of everyone who signs in there (see [Trust](#trust)).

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

`taskies_client::sync::run` pulls what is new after the cached cursor, runs the tool, and pushes each `Put` with the `seq` the record had when read as `base`, in batches of 500; a refused change (another device was faster) keeps the server's copy, and the answer names it. Records stay in memory and are never written to disk; tools never write attachments. Text from the server reaches the model only as one short line (a refused change, an error), so an untrusted server cannot instruct the model that reads the tasks.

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
- **Inbox.** The app's Inbox stays on the device. `taskies-mcp` never creates another Inbox on the server or adds tasks to it. Tasks previously added to a server Inbox remain accessible with `search_tasks`. Move them to a synced project with `update_task` and its `projectId` to see them in the app.
- **List names.** A typed `#Work` first prefers your own list among equally long matches. A typed `/Section` only searches someone else's list when you name that list or pass its `projectId`. If multiple lists still fit, `add_task` returns `projectChoices` with their IDs and names and changes nothing. Choose one and retry with its `projectId`.
- **Recurring tasks.** `complete_task` moves a repeating task to its next date and keeps it open; it is never deleted, copied or crossed out ([recurrence](./recurrence.md)). Repeats after completion count from the day in the caller's `utcOffsetMinutes`.
- **Shared lists.** The tools also see the [lists shared with the account](./sync.md#shared-lists). A change its role refuses comes back as an error with the reason. [Encrypted ones](./e2ee.md#shared-lists) work once the person joined them in an app; `taskies-mcp` invites nobody and accepts no keys.
- **Conflicts.** Writes use the `seq` read a moment earlier as `base`; if a device changed the record in between, the later change wins as in [sync](./sync.md).

## Stdio

`taskies-mcp serve` is a small program an AI client starts on the person's device, like any local MCP server. It serves every Taskies account, with or without end-to-end encryption.

```sh
cargo build --release -p taskies-mcp          # target/release/taskies-mcp
taskies-mcp login --server https://tasks.example.com
```

`login` asks for the username and password and signs in over OPAQUE with rsauth's Rust client, so the password never leaves the device (after a rotation of the server's OPAQUE setup it also registers the password again under the current setup, rsauth ADR-017; a failure is logged as `client.opaque.rekey-failed` and leaves the sign-in as it is; the device token of the sign-in stays in the secret store after `logout`, so wrong passwords from elsewhere do not lock this device out) (or takes a pasted session token with `--token`, for accounts that sign in with OpenID Connect or email, or that need a second sign-in step), then, when the account has a key vault, for the encryption passphrase (or a recovery key with `--recovery`). It prints the client configuration:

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
- **Keys.** The vault is unlocked with rsauth's client (`rsauth::vault::unlock`), which checks the vault's seal. The session token, the data key and the highest vault epoch seen for the account are kept in the system's secret store: Keychain on macOS, Credential Manager on Windows, Secret Service on Linux. Machines without one (a headless server) set `TASKIES_MCP_STORE=file`, which keeps them in `taskies-mcp/<profile>.json` in the user's configuration folder, readable by the owner only (written through a new temporary file, in a folder only the owner can open); that file holds the key in the clear, like the desktop app's local store. Secrets are read from the terminal without echo and never printed or logged.
- **Key checks.** When the vault's key id differs from the device's key, or the server says there is no vault, the bridge stops with a message and sends nothing, so a server cannot switch the device to plaintext or another key. That holds even when the server shows the signed end of the key, since a server can keep one that it refused ([e2ee.md](./e2ee.md#turning-off)). So `login` and `unlock` refuse a server that reports no vault for an account this device knew as encrypted, until the person runs them with `--encryption-off` and types `OFF` (after turning encryption off in the Taskies app). At sign-in, `rsauth::vault::unlock` checks the vault's seal, and a vault older than the highest epoch seen for the account is refused, whatever its key: epochs rise for the life of the account, across vaults of new keys. The sync API itself accepts only envelopes of the vault's key id for an encrypted account.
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

The hosted server runs up to four tool calls at a time. Each call reads up to 32 MiB of API responses in total. It releases record bodies when the call finishes or is cancelled and pulls again for the next call. The grant retains its vault keys, sharing revision and list ownership bindings. For larger accounts, use the [stdio transport](#stdio).

### Sign-In

MCP's authorization flow ([MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)): OAuth 2.1 with discovery, dynamic client registration and PKCE, served by `taskies-mcp` itself (`apps/mcp/src/oauth.rs`, `http.rs`). rsauth is used as it is.

| Route | Does |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` (and `/mcp` after it) | Protected resource metadata (RFC 9728): the resource `<url>/mcp` and its authorization server `<url>` |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414): `code` only, PKCE `S256` only, public clients only (`none`), the `iss` parameter (RFC 9207) |
| `POST /register` | Dynamic client registration (RFC 7591), open to every client. Redirect URIs must be `https`, or `http` on a loopback address (any port, RFC 8252); at most 5. The client id is the registration itself, encoded, so clients stay registered across restarts with nothing stored |
| `GET /authorize` | The sign-in page, after checking the client, the redirect URI, PKCE and `resource` (RFC 8707). Every refused request gets an error page, never a redirect, since anyone can register a client with any redirect URI |
| `POST /authorize` | The page's form: signs in and redirects (`303`) to the client with `code`, `state` and `iss`, or sends the browser to the [OpenID Connect](#openid-connect) provider |
| `GET /callback`, `POST /unlock` | The way back from the provider, and the passphrase page of an encrypted account after it |
| `POST /token` | `authorization_code` with `code_verifier`, and `refresh_token`, which first checks the session with the API. Access tokens last an hour, and a grant holds one at a time; refresh tokens rotate on every use |

The sign-in page offers the methods the API accepts (`GET /api/auth/setup`, asked at most once a minute): **Sign in with** the OpenID Connect provider, and the Taskies username and password, and, for an account with end-to-end encryption that the password does not unlock, its encryption passphrase or a recovery key. It names the client and the host the code goes to, offers **Read only**, and says who can read the data ([Trust](#trust)). It is one HTML page with its style inline, no scripts and nothing from another host, under a Content Security Policy of that style's hash, `frame-ancestors 'none'` and `X-Frame-Options: DENY`; the form only accepts posts from its own origin.

Both the sign-in and unlock pages set the referrer policy to `same-origin` in HTML. This keeps the browser's `Origin` on form submissions even when a reverse proxy sets `Referrer-Policy: no-referrer`. The server refuses foreign and `null` origins.

To run the hosted sign-in check with Node 22 or newer and Chromium, use `cargo test --locked -p taskies-api --lib routes::mcp::hosted_mcp_chromium -- --ignored --exact`. Set `CHROME_BIN` if the executable is named differently. The check starts local servers and a temporary browser profile, unlocks an encrypted test account, and adds and finds a task.

On submit with a password `taskies-mcp`:

1. Signs in to the API over OPAQUE with rsauth's client (the key stretching runs on this machine, at most two sign-ins at a time; others wait up to 20 seconds, then get "busy, try again"). It keeps no device token, which would stand for everybody who signs in here, so an account that strangers locked waits here too. The result is a normal rsauth session, which the account's session list (`GET /api/auth/sessions`, Settings, Accounts) shows as `taskies-mcp (<client name>)`.
2. Reads the vault. Without one, a connection can proceed only when the encryption field is empty. Supplying a passphrase or recovery key requires a vault. The unlock page always requires a vault. If the server cannot confirm encryption, MCP signs the new session out. With one, the sign-in's OPAQUE export key opens the vault's [password slot](./e2ee.md#password-slot), with no other prompt; without a password slot (or a stale one), the passphrase or recovery key typed on the page opens it. A wrong or missing key signs the new session out again and shows the page with the error.
3. Keeps a grant in memory: the session, the vault's key id, the data key inside the records cache, and the access (full or read only). The code it sends back is good for one exchange within 60 seconds.

A grant ends, and its tokens stop working at once, when:

- **The session is revoked or expires** in Taskies (signing it out, "Sign out other devices", a password change). Every tool call and every refresh first reads the account's vault with the session (`GET /api/auth/vault`), so the next one answers `401` (or `invalid_grant`) and the client starts the sign-in again.
- **A redeemed authorization code or rotated refresh token is presented again.** The server ends the grant, including its current tokens. A grant also needs a fresh sign-in after 1,024 refreshes to bound the credential history.
- **The vault changes**: the account turned encryption on, off, or to another key. The grant ends and its session is signed out, so a server can never switch a connection to plaintext or another key; the person confirms by signing in again.
- **`taskies-mcp` restarts**: grants, data keys and records live in memory only, so people sign in again.
- It is unused for 30 days, or the same account signs in an eleventh time (each account keeps its 10 most recently used grants). One server holds at most 1,024 grants across everyone; past that, the page says it is full. Up to 10 codes per account and 256 across the server can wait for exchange. An unused code expires after 60 seconds. The server checks every second for expired codes and idle grants and signs their sessions out.

An account that still waits for an administrator's approval is told so and not connected. Accounts whose password sign-in needs a second step (two-factor authentication), and accounts that sign in with email or a passkey only, cannot use the page yet. They use the [stdio](#stdio) transport with `--token` on their own device.

For encrypted accounts, writes follow the same rules as stdio. Each is sealed under the vault's key id before it leaves, a pulled record that is not an envelope of that key is left out (until an app has encrypted it again), and tools never write attachments. The sign-in does not move a password record after a rotation of the server's OPAQUE setup (rsauth ADR-017); the person's next sign-in in the Taskies app does that and wraps the password slot again.

### OpenID Connect

When the API has `oidc` on ([env.md](./env.md#openid-connect)), the page offers "Sign in with Authelia" (the provider's `AUTH_OIDC_NAME`) with no setting here. Operators add one redirect URI to the client the web app uses: `<url>/callback`, for example `https://mcp.tasks.example.com/callback`. The second factor, if any, happens at the provider.

1. The button starts the authorization code flow with PKCE (`S256`), a `state` and a `nonce`, as that public client. The AI client's request waits in memory for at most 15 minutes under a random cookie of this browser (`HttpOnly`, `SameSite=Lax`, and `Secure` with the `__Host-` prefix over `https`).
2. `GET /callback` takes an answer only from the browser that holds the cookie, once, with the right `state` and issuer (`iss`, RFC 9207, required when the provider promises it). Without the cookie, someone could start a connection for their own AI client, send another person the provider's address, and receive that person's tasks.
3. `taskies-mcp` redeems the code at the provider and trades the ID token at `POST /api/auth/oidc/session`, where the API checks its signature, issuer, audience, expiry and nonce. Nothing of the provider's tokens is kept.
4. An account with end-to-end encryption gets a second page for its encryption passphrase or a recovery key, since a provider sign-in opens no vault. Five wrong tries, or 15 minutes, end the sign-in and its session.

From there the connection is the same as after a password. The provider must be `https` (`http` only on this machine).

### Read Only

With **Read only** on the page, `tools/list` lists only the tools that never change data (`readOnlyHint`), and calling another one answers "This connection is read-only" as a tool error. The choice holds for the grant; connect again to change it. The stdio transport offers all tools. The in-app [AI Helper](./assistant.md) checks its list permissions and asks for approval before every change.

### Trust

Whoever runs an HTTP `taskies-mcp` can read the data of everyone who signs in there: it sees a password typed on its page (OPAQUE keeps it from the API, not from the page that runs the client), holds the data keys of encrypted accounts in memory, and reads every record its tools touch. The API server still sees neither the password nor the data key. The AI provider sees what the tools return. People should connect only to an MCP server whose operator they trust, or run their own; the sign-in page says so.

Anyone can register a client, so the page shows where the code goes (the redirect host): a person who did not start the connection from their AI app should not sign in.

### Connecting a Client

Add `https://mcp.tasks.example.com/mcp` as a custom connector (Claude.ai: Settings, Connectors, Add custom connector; ChatGPT: Settings, Connectors, Create) and sign in on the page that opens. Claude Code:

```sh
claude mcp add --transport http taskies https://mcp.tasks.example.com/mcp
```

then `/mcp` in Claude Code to sign in.

## Not Yet

Attachment contents cannot be read, projects cannot be archived, and resources read in UTC. A confirmation by the server itself for deletes and large changes (MCP elicitation needs a server-sent event stream, which the HTTP transport does not keep) and an action log are still open; deletes rely on the client's confirmation of `destructiveHint`. The sign-in page offers no second sign-in step after a password and no email or passkey sign-in.
