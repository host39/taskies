# Sync

Taskies works offline first: the device's store (IndexedDB on the web, SQLite in the apps later) is the source of truth, and sync backends exchange changes with it (issue #4). This page is the contract between the web client, the Taskies API (issue #5) and the CalDAV and EteSync adapters. Change it here first, then in code.

See [Optional App Links](integrations.md) for isolated peer cursors, retries and account consent.

## Supported Formats

Before `1.0.0`, Taskies supports a fresh database and fresh device profiles with matching server and client builds. It provides no backward compatibility. Keep existing installations separate. [Backup and restore](backup.md) use the current format.

The app rejects mismatched store versions without changing the saved data. Optional task fields have defaults because current devices can omit empty values. A linked app patches only fields it owns so that unrelated task data survives. Sync keeps edits queued when it cannot verify their target. A missing CalDAV alarm cache stays silent until a successful sync can rebuild it from the observed resource. An absent reminder edit never authorizes a change to the server's alarms.

## The Client Holds the Data

The server does no pagination, search, filtering, or sorting for the apps ([#64](https://github.com/host39/taskies/issues/64)):

1. At sign-in (and on a new device) the client pulls **all** of the account's records.
2. It keeps them locally: IndexedDB in the browser, SQLite in the desktop and Android apps.
3. Lists, search, filters, sorting, grouping, and paging all run on the device, with the rules of `taskies-domain` through `@taskies/wasm`.
4. Changes go back as sync pushes, and the client pulls other devices' changes after its cursor.

The only batching is transport: a pull stops at 1,000 records or 1 MiB of stored JSON data and sets `more: true` when another page remains, so a big account downloads in several requests instead of one slow, fragile one. It is not paging for the UI. The sync transport uses sealed records for every Taskies account. Its cursors and revisions operate on record metadata ([Encryption](./e2ee.md)).

## Accounts

A sync backend the user connects is an **account** (an "instance" in #4). Any number of accounts of any kind can be connected at once: Taskies API, CalDAV, EteSync, WebDAV, or an Android task list synced by DAVx⁵. The Inbox and projects without an account stay on the device. CalDAV, EteSync and WebDAV servers are reached straight from the app, so in a browser the server must allow the site (CORS, see each section below). EteSync turns every task list into an end-to-end encrypted project and the password never leaves the device.

| Kind | Why it is offered |
| --- | --- |
| Taskies API | Everything syncs (sections, time entries, estimates, attachments, labels, saved filters, view options, settings), with optional end-to-end encryption |
| CalDAV | The open standard for tasks (`VTODO`): Nextcloud, Radicale, Baïkal, Fastmail and iCloud hold the tasks, and other task apps (Tasks.org through DAVx⁵, Thunderbird, Apple Reminders) read and edit the same lists |
| EteSync | End-to-end encrypted task lists on a server Taskies does not run, shared with EteSync's own apps |
| WebDAV | Sync Taskies records and files through a dedicated WebDAV folder |
| DAVx⁵ | Link a task list synced by DAVx⁵ through OpenTasks or jtx Board on Android |

| Field | Meaning |
| --- | --- |
| `id` | Random id, made on the device |
| `kind` | `taskies`, `caldav`, `etesync`, `webdav` or `davx` |
| `name` | What the sidebar shows, for example "Work Nextcloud"; renamed from Settings, Accounts or the menu of the account's sidebar heading, without changing anything on the server |
| `url` | Server base URL (`https://tasks.example.com` for Taskies, the CalDAV principal or home set URL for CalDAV, the Etebase server for EteSync, the sync folder for WebDAV). Empty for DAVx⁵ |
| `username` | CalDAV, EteSync or WebDAV user name. For DAVx⁵, the Android account name. Empty for Taskies |
| `state` | Sync state owned by the adapter: `{ cursor }` for Taskies, `{ calendars: [{ projectId, name, state }] }` for CalDAV, `{ stoken, lists: [{ projectId, uid, etag, key, name, color, state }] }` for EteSync |
| `order` | Position in the sidebar and settings |
| `createdAt`, `updatedAt` | Timestamps in milliseconds |

Each account keeps its Taskies token, CalDAV or WebDAV password, or EteSync session in a separate `secrets` row. Account settings and secrets stay on the device and are excluded from backups. Browsers keep credentials in the site's IndexedDB storage.

The desktop apps seal every secret row with RSAuth, including linked app sessions and the app backup password. The system secret store protects a separate key for this installation. SQLite commits the sealed row together with its account, queued changes and sync position. The app verifies the key before the first write. It refuses to open or overwrite credentials without their key marker.

If the desktop system store is locked or unavailable, you can still read and edit tasks. The device keeps queued edits. Unlock the system store and reopen Taskies to resume sync. An encrypted backup that cannot read its password fails without writing a file.

Android keeps credentials in the app's private SQLite database. Its Keystore protects unlocked account keys separately. If the database already carries a credential encryption marker, Android leaves the credentials untouched and pauses access to them.

A Taskies connection remembers the server and the signed-in user's stable ID separately from its sync position. Settings shows the verified display name. Signing in again checks that the new session belongs to that same person before replacing the token or starting sync. If the stored identity is missing or does not match, its tasks, queued edits and sync position stay on the device. Use **Add Separate Account** to connect another person without giving them the existing connection.

Membership:

- Every project has an optional `account` (account id). Empty means local only. Sections, tasks, time entries and attachments belong to the account of their project (time entries and attachments through their task).
- Labels, saved filters, view options and settings follow the **home account**, a Taskies or WebDAV account chosen in settings (`settings.homeAccount`). Without one they stay local. When choosing the home account, existing records in that account take precedence over local copies. Taskies reads them before sending the local records the account still lacks. CalDAV keeps labels as `CATEGORIES` on each task, so labels still travel with CalDAV tasks.
- Moving between Taskies and WebDAV accounts first copies the hierarchy with new IDs. Devices can pull either account first. The moving device records the pending move in the same transaction as the copy, then reads the destination records and verifies each file by size and checksum before removing the originals at their observed revisions. A failed connection leaves the move pending for retry after restart. A conflicting edit keeps both copies for review. Sync the source first and disconnect shared lists and linked apps before moving.
- Cross-account transfers involving CalDAV or EteSync offer **Copy** instead. Calendar servers cannot confirm every Taskies field and attachment, so the original stays in its account.
- Removing an account asks whether to keep its projects as local ones or delete them from this device. Before deleting, Taskies tries one last sync. It shows a count and asks again if unsent changes or files are still on the device. Keeping the projects locally preserves the remaining edits. Other accounts are never touched.
- `settings.defaultAccount` picks the account of new projects. The Inbox is always local. Tasks created remotely through MCP need a synced list.
- `settings.homeAccount`, `settings.defaultAccount` and `project.account` name accounts of this device, so they never leave it: the engine strips them from what it pushes and keeps the local values when it stores what it pulls.
- A CalDAV account maps each project to one task calendar. Its first projects come from the calendars picked when it is added; "Add task lists" in settings picks more later (each becomes a new project), and "Stop syncing" drops one: the project and its sub-projects stay on the device as local ones, and the calendar and its tasks stay on the server as they are (no outbox entries are left for them).
- A project made in a CalDAV account, or moved into one, gets a new calendar (`MKCALENDAR`) in the account's calendar home set at the next sync, named after the project, in its colour, for `VTODO`s only; then its tasks go up. Sub-projects get calendars of their own (CalDAV has no nesting). When the server refuses the calendar, the project's tasks wait in the outbox and the account shows why. Moving a CalDAV project to local storage deletes its tasks there and drops the calendar from the account (the empty calendar stays on the server; moving the project back uses it again).
- Renaming or recolouring a project of a CalDAV account renames or recolours its calendar (`PROPPATCH` of `displayname` and `calendar-color`) at the next sync. A calendar picked from the server keeps its colour until the project's colour is changed. When the server refuses a property (a shared or read-only calendar), the change stays on the device and the account says so once; a server error tries again at the next sync.
- An EteSync account syncs every task list of the user: each list is a project of the account, a new list on the server becomes a new project at the next sync, and a project made in or moved into the account gets a new list. Renames go both ways. A list deleted on the server, or one the user lost access to, leaves the device with its tasks.
- New projects, Move to Account and the default account offer Taskies, CalDAV, EteSync and WebDAV. The Home Account offers Taskies and WebDAV. DAVx⁵ links to an existing system task list. The Taskies encryption switching rules also cover CalDAV, WebDAV and DAVx⁵. See [End-to-End Encryption](./e2ee.md#switching-rules).
- Membership is decided in `taskies-domain` (`sync::accounts`, `sync::move_project`), reached through `recordAccounts` and `moveToAccount` in `@taskies/wasm`.

## Client Engine

The web and Rust clients validate the record id and domain fields on receipt, including after decryption. A shared row must also match its list. Members receive the shared fields only. The adapter skips invalid rows with a warning, keeps the last valid copy and leaves a pending edit in the outbox when the server’s conflict copy is invalid.

At startup the workspace checks stored rows before views and reminders run. It hides unreadable rows and names the affected list when known. Original rows, attachment files and pending edits stay on the device. A calendar task hidden only for its title can recover from a valid, at least as recent copy from its original account and list if there is no pending edit. Sync preserves other hidden rows and pending edits. Importing a valid copy with the same id replaces a hidden row and resumes sync for it. The workspace checks stored rows again when it next opens.

The web app wraps its store so every local write also records the changed record in an **outbox** (`kind`, `id`), in the same IndexedDB transaction. A sync run, per account and independently of other accounts:

1. Collect the outbox entries that belong to the account.
2. Call the adapter with them and the account's `state`. The adapter pushes, pulls, and returns remote changes plus the new `state`. (A Taskies adapter whose account is not encrypted pulls before it pushes, see [e2ee.md](./e2ee.md#client-rules).)
3. Apply remote changes to the store without adding them to the outbox and without an undo entry, and update the workspace in memory.
4. Clear the outbox entries that the adapter confirmed. Entries changed again during the run stay.

Outbox entries are keyed `account|kind|id`, hold the record as it was when the change deletes it (`was`), and carry a growing `version`, so step 4 can tell an entry changed during the run. A record that moves between accounts gets an entry in both. The device-only `meta` store keeps, per `account|kind|id`, the Taskies `seq` last seen (the `base` of the next push), updated from `accepted`, `rejected` and `pull`.

Idle runs read the current accounts, credentials, outbox and sync metadata without rereading workspace records when the reviewed snapshot still matches the store revision. A different revision requires a fresh snapshot before merging or acknowledging changes.

Runs start on load, two seconds after the last local write, every five minutes, when the window gets focus, when the browser comes back online, and from "Sync now". One failing account shows its error in the sidebar and never blocks another. The status indicator shows synced, syncing, offline, error or signed out per account. A `401` signs the account out (the token is kept until the user signs in again or out); a `429` holds scheduled runs back for `Retry-After`, while "Sync now" still runs.

### Android Background Sync

`SyncWorker.kt` (WorkManager) syncs accounts and linked apps while the app is not on screen: about every 30 minutes with a connection and when the battery is not low, and once 15 seconds after the person leaves the app, or when a connection is back. Android decides the exact time, and may hold a run back for hours on a phone that lies still.

A run uses the same engine, adapters and links as the app:

1. If the app is still in memory, its own page syncs.
2. Otherwise `SyncPage.kt` loads the web build in a web view without a window. Tauri needs an activity, so `apps/web/src/background/host.ts` sends the page's store, key and HTTP commands over a message port to `packages/native/src/headless.rs`. The page can load only the app's own files.
3. The page processes the widget, quick capture and alarm queues, then syncs and updates widgets and scheduled reminders. It acknowledges each successful action by ID, and the next run can retry an unacknowledged entry.
4. The run ends when the page is done, or after five minutes. Opening the app ends it at once, and the app takes over the store. Whatever was not stored yet goes out with the next run. Runs never overlap: a second one waits for the first.

An encrypted account syncs with the key the Android Keystore holds, and stays locked without one. DAVx⁵ lists wait for the open app. A device without any account runs nothing, so its widgets and quick captures wait for the app. Force-stopping the app in the system settings stops background runs until it is opened again. Without WebView 88 or newer, only the app itself syncs. `SyncWorkerTest.kt` runs all of this on an emulator.

## Taskies API

The server stores each record as JSON, the same shape the web store holds (the camelCase serde of `taskies-domain`), so a new field needs no migration.

### Authentication

rsauth, mounted at `/api/auth` through its axum adapter, with the methods `AUTH_METHODS` enables ([env.md](./env.md#authentication)): passwords, OpenID Connect (Authelia and other providers), and email codes and links. The web app's sign-in screen shows the methods `GET /api/auth/setup` reports, and every method ends in the same RsAuth session token, which the web app keeps in the account's secret and sends as `Authorization: Bearer <token>` on every call. Every `/api/v1` route is behind the rsauth guard, and every query is scoped to the caller's user id.

The API normally has 30 seconds to read the request and produce a response. Attachment transfers, manual backups, and restores get 10 minutes to produce response headers. The app allows 11 minutes for those requests and their responses. The API checks the session again before storing an attachment.

Every sign-in is made for one server (rsauth ADR-027), so a dishonest server cannot pass it on to another one. The client binds the password's proof, the OpenID Connect nonce and each WebAuthn challenge to the origin it sends its requests to (`apps/web/src/sync/bind.ts`, `packages/client/src/signin.rs`), and the API compares that with `AUTH_PUBLIC_URL`. When the two differ, the sign-in is refused, and the app names the address.

- **Password (OPAQUE):** the password never leaves the device. rsauth's OPAQUE client (rsauth ADR-011, suite `opaque-v1`: ristretto255, 3DH with SHA-512, Argon2id key stretching on the device) runs in the web app as WebAssembly from `@taskies/wasm/crypto` (`opaqueLogin`, `opaqueRegistration`) inside a dedicated Web Worker (`apps/web/src/sync/opaque`), so the key stretching does not freeze the page and the password and client state stay in the worker between start and finish, and natively in `taskies-mcp`. Sign-in is `POST /api/auth/opaque/login/start` with `{ username, credentialRequest, device }`, then `POST /api/auth/opaque/login/finish` with `{ login, credentialFinalization, serverProof }`; the finish answers a new device token, which the device keeps for that server and username, also after signing out (`apps/web/src/sync/devices.ts`). It opens nothing: with it, wrong passwords from elsewhere do not lock this device out; a wrong password fails on the device after the start, which the server already counted as a failed attempt. Sign-up is `POST /api/auth/opaque/register/start` and `/finish` (the first account with the setup token, `AUTH_REGISTRATION` for later ones), and the client checks the new password against the server's minimum (15 characters by default) and a maximum of 256 UTF-8 bytes. Each finish also gives the client OPAQUE's export key, which the server never sees: it moves from the worker to the page (transferred, so no copy stays in the worker), unlocks the key vault's password slot or wraps it again, and is zeroed right after; it is never sent, logged, or stored ([e2ee.md](./e2ee.md#password-slot)). Settings, Accounts changes the password with `POST /api/auth/opaque/password/start` (`{ credentialRequest, registrationRequest }`: a sign-in with the current password and a registration of the new one) and `/finish` (`{ change, credentialFinalization, serverProof, registrationRecord }`), after a step-up where two-step sign-in asks for one; the other sessions and the sign-in passkeys end. The app says so, names the address whose mailed codes can still sign in, and can remove it (`DELETE /api/auth/email`). There is no classic sign-in that sends the password and no fallback to one: accounts made before OPAQUE must be enrolled again (an administrator's enrollment token, `POST /api/auth/opaque/enroll/start` and `/finish`) or registered anew. The server needs `AUTH_OPAQUE_KEY` ([env.md](./env.md#passwords)).
- **Rekey after a setup rotation** (rsauth ADR-017, [env.md](./env.md#rotate-the-setup)): while the account's record is still under `AUTH_OPAQUE_KEY_PREVIOUS`, the sign-in finish (the `200` session, or the `202` second step) carries a single-use `rekey` grant. The same worker, which still holds the password, then registers it again under the current setup with the new session: `POST /api/auth/opaque/rekey/start` (`{ rekey, registrationRequest }`) and `/finish` (`{ registration, registrationRecord }`), without asking for the password again. After a second step the worker waits for the step's session and ends when the step expires or is cancelled; without a grant it ends with the sign-in. The new record gives a new export key, and the engine wraps the vault's password slot again from the sign-in's export key to the new one ([e2ee.md](./e2ee.md#password-slot)). A failed rekey never blocks the sign-in: it is logged (`web.auth.rekey.failed`, without the grant, the token, or a key) and the next sign-in tries again. `taskies-mcp login` does the same natively (`client.opaque.rekey-failed`), without a password slot.
- **OpenID Connect:** "Sign in with `AUTH_OIDC_NAME`" runs the authorization code flow with PKCE (`S256`) in the browser (`oauth4webapi`): discovery from the issuer the server reports, a random `state`, `nonce` and verifier in the tab's sessionStorage, the redirect to the provider, and the callback route `/auth/callback`, which removes the flow from storage, checks `state`, redeems the code at the provider's token endpoint, and posts `{ idToken, nonce }` to `POST /api/auth/oidc/session`. The provider gets the nonce bound to the server, and the server gets the nonce itself. The account being added (its server and name) or signed in again travels in the same flow; after sign-in the app returns to Settings, never to an address from the request.
- **In the apps:** the desktop and phone apps open the provider in the system browser instead; see [OpenID Connect in the Apps](#openid-connect-in-the-apps).
- **Email:** the address goes to `POST /api/auth/email/start`; the code from the mail to `POST /api/auth/email/verify` `{ email, code }`. The mail's link opens `/auth/email?server=...#token=...`, which removes the token from the address bar, sends no referrer, and posts `{ token }` only when "Continue signing in" is pressed, and only to the server this browser asked for the mail (kept in localStorage without any secret until the code expires).
- **Second step (two-factor authentication):** with rsauth's `AUTH_MFA=true`, `POST /api/auth/opaque/login/finish` and `POST /api/auth/email/verify` (code or link) answer `202` with `{ status, challenge, factors, expiresAt }` instead of a session. The app keeps the challenge in memory only and shows the second step: for `mfa_required`, a six-digit code from an authenticator app or a recovery code goes to `POST /api/auth/mfa/verify` `{ challenge, code }`, and "Use a security key" (offered when `factors` lists `webauthn` and the browser has WebAuthn; not in the desktop and phone apps, whose web views lack it) runs `POST /api/auth/mfa/webauthn/begin`, `navigator.credentials.get` with the server's options, and `POST /api/auth/mfa/webauthn/finish` `{ challenge, credential }`. For `mfa_enrollment_required` (a role in `AUTH_MFA_REQUIRED_ROLES` without a factor), the app starts an authenticator with `POST /api/auth/mfa/totp/begin` `{ challenge }`, shows the setup key to type, the `otpauth://` link as a QR code drawn on the device, and the link itself, which opens the authenticator app on the same device, and finishes with `POST /api/auth/mfa/totp/confirm` `{ challenge, code }`. Each answers a session like a sign-in. A wrong code shows the server's message (`INVALID_CODE`); too many lock the step (`429 MFA_LOCKED`), and the button stays off for the `Retry-After` wait. "Start over" drops the challenge, which also expires after `AUTH_MFA_CHALLENGE_MINUTES`. `taskies-mcp login` still refuses accounts with a second step.
- **Passkey (rsauth ADR-015):** with `passkey` in `AUTH_METHODS` (it needs `AUTH_MFA=true` and `AUTH_MFA_WEBAUTHN=true`, [env.md](./env.md#passkey-sign-in)), `GET /api/auth/setup` lists `passkey`, and the sign-in screen in a browser offers "Sign in with a passkey" (not in the desktop and phone apps, whose web views lack WebAuthn, and not on a first run). It calls `POST /api/auth/passkey/begin`, which answers a single-use ceremony `token` (5 minutes) and request options without `allowCredentials` and with `userVerification: "required"`, runs `navigator.credentials.get` with them, and sends `POST /api/auth/passkey/finish` `{ token, credential }`. The answer is a session without a second step. While the password form is on show and the browser supports conditional mediation (`PublicKeyCredential.isConditionalMediationAvailable`), the username field is marked `autocomplete="username webauthn"` and a ceremony waits in the background with `mediation: "conditional"`, so the browser offers passkeys in its autofill; it is aborted when the person picks another method or presses the button (a browser runs one request at a time), and started again 30 seconds before it expires. The assertion is sent without extension results, so no PRF output leaves the device. Every refusal is `401 PASSKEY_REJECTED`, shown as the server words it; `429` keeps the button off for the wait; a pending account goes on to the signup request like a password sign-in. Passkeys are registered in Settings, Accounts (below) with `passkey: true`.
- **Managing two-step sign-in:** Settings, Accounts shows a "Two-step sign-in" group for each signed-in Taskies account on a server with `AUTH_MFA=true` (read from `mfa` in `GET /api/auth/me`; hidden otherwise). A switch says whether it is on. "Add authenticator app" calls `POST /api/auth/mfa/totp/begin` with the session, shows the `otpauth://` link as a QR code drawn on the device (the matrix comes from the `qrcode` crate in `@taskies/wasm/crypto`, `qrCode`; nothing is fetched) and as a setup key to type, and confirms with `POST /api/auth/mfa/totp/confirm` `{ code }`. Where `GET /api/auth/mfa/webauthn` answers (`AUTH_MFA_WEBAUTHN=true`) the keys are listed, and "Add security key" (browsers only, like the second step) runs `POST /api/auth/mfa/webauthn/register/begin`, `navigator.credentials.create`, and `register/finish` `{ credential, label }`. Where the server offers passkey sign-in, the dialog has "Use it to sign in (passkey)", which sends `{ passkey: true }` in both register bodies (the browser then makes a discoverable credential that verifies the user, default name "Passkey"), and the list marks such keys "Signs in on its own". "New recovery codes" (`POST /api/auth/mfa/recovery-codes`) shows the codes once with Copy and Download. Removing the app (`DELETE /api/auth/mfa/totp`) or a key (`DELETE /api/auth/mfa/webauthn/{id}`) and turning it off (every key, then the app) ask for a fresh code, recovery code, or key assertion (`POST /api/auth/mfa/step-up/webauthn/begin`) in the body. When rsauth answers `401 STEP_UP_REQUIRED`, the app steps the session up with that factor (`POST /api/auth/mfa/step-up`) and asks for a second one, as an authenticator code works only once; adding a factor retries once stepped up. `REAUTH_REQUIRED` (the first factor, or a sign-in passkey) asks the person for their password (`POST /api/auth/opaque/confirm`) or a code mailed to the account's address (`POST /api/auth/email/change` and `/confirm`), then tries again. Adding or removing a factor signs out the account's other devices.
- **First run without passwords:** the setup token is entered on the sign-in screen and sent with `POST /api/auth/oidc/setup` or `/api/auth/email/setup` right after sign-in (email: with the code, not the link).
- **Pending accounts:** new OpenID Connect and email accounts may wait for approval; the app adds the account and says so, and it syncs once an administrator approves it.

### OpenID Connect in the Apps

The Tauri apps never show the provider's sign-in page in their own web view: they open it in the system browser, which holds the person's provider session and password manager, as RFC 8252 asks of native apps. The flow is the web app's, with another redirect URI, and the flow's secrets in localStorage (the app may be closed while the person is at the provider):

- **Desktop** (`apps/dca/src/oidc.rs`): `oidc_listen` binds `127.0.0.1` on a free port and the redirect URI is `http://127.0.0.1:<port>/callback`. The listener takes the one `GET /callback`, answers "You can close this tab", hands the URL to the web app (event `oidc-return`), shows the window, and stops; a newer sign-in replaces it and it gives up after 15 minutes.
- **Android**: providers such as Authelia take only `http` and `https` redirect URIs, so the redirect URI is the API's `GET /api/oidc/app` (`apps/api/src/routes/oidc.rs`). That page passes only the answer's parameters (`code`, `state`, `iss`, `error`, `error_description`, `error_uri`) on to the app link `app.taskies:/oidc`, which the deep-link plugin registers, at once and behind an "Open Taskies" button for browsers that wait for a tap. It loads nothing, runs no script, and sends no referrer.

Either way the app opens `/auth/callback` with the answer (`apps/web/src/sync/return.ts`), which finishes as in the browser. Another app that claims the same scheme or port gets a code it cannot redeem without the PKCE verifier, which never leaves the app. The provider's client stays one public client with the three redirect URIs ([env.md](./env.md#openid-connect)); rsauth checks only the ID token, so it needs no change.

### Storage

Table `records`: `user_id` (references `auth.users (id)`, cascade on delete), `kind`, `id`, `data` (`jsonb`, null for a deletion), `seq` (`bigint`, from one global sequence, set on every write), `updated_at` (client milliseconds of the change), `created_at`. Primary key (`user_id`, `kind`, `id`); index (`user_id`, `seq`). Deletions stay as tombstones so every device learns about them.

### `POST /api/v1/sync`

Request:

```json
{
  "cursor": 0,
  "push": [
    { "kind": "tasks", "id": "t1", "data": { "id": "t1", "title": "..." }, "updatedAt": 1796376600000, "base": 41 },
    { "kind": "labels", "id": "l9", "data": null, "updatedAt": 1796376600000, "base": 40 }
  ]
}
```

- `cursor`: the highest `seq` this device has seen for the account; `0` or absent on first sync.
- `push`: at most 500 changes. `data: null` deletes. `base` is the `seq` of the record when the device last saw it (`null` for a record it never got from the server).

Rules, applied in one transaction per request:

- `kind` must be one of `projects`, `sections`, `labels`, `tasks`, `filters`, `views`, `settings`, `timeEntries`, `attachments`. `id` is 1 to 200 characters without control characters and equals `data.id`. `updatedAt` is a Unix time in milliseconds from 0 to the end of the year 9999, and `base`, when sent, is not negative. `data` is at most 256 KiB and holds no NUL character (U+0000) in any key or string, which Postgres `jsonb` cannot store. Kinds with a domain type (`Project`, `Section`, `Label`, `Task`, `SavedFilter`, `TimeEntry`, `Attachment`) must deserialize into it and pass its rules in `taskies-domain` (`Task::check`, `Project::check`, `Label::check`, `Section::check`, `SavedFilter::check`, `TimeEntry::check`, `attachment::check`; see [Domain Rules](#domain-rules) and [Attachments](#attachments)); `views` and `settings` must be JSON objects. A change that fails is rejected with a reason that names the field (`The tasks record is invalid: title: must not be empty.`); the others still apply.
- **Project transfers.** `POST /api/v1/sync/retire` takes the last verified cursor and a single batch of tombstones with exact bases. The source server checks the caller’s own records inside one transaction. Any new child, changed revision or shared project leaves all rows untouched. Projects exceeding the single batch limit (500 rows) keep both copies. WebDAV verifies the document revision under its folder lock and writes the tombstones in one conditional replacement.
- **Encryption** ([Server Rules](./e2ee.md#server-rules)). Non-deleted records must use a sealed account or shared-list envelope under an allowed key. The API checks the envelope and routes by its metadata. The receiving client verifies and opens the stored content.
- **Conflicts.** `updatedAt` is when the record was changed on the device, also for a deletion made offline and pushed later. When `base` equals the stored `seq`, or the record does not exist, the change is accepted. Otherwise someone else wrote the record since this device saw it: the change with the later `updatedAt` wins, and on a tie the server's copy wins. A losing push is answered in `rejected` with the server's copy, which the device then stores.
- **Create If Missing.** A live owned change with `createIfMissing: true` and `base: null` requests creation only if there is no server row. An existing live record or tombstone wins regardless of `updatedAt`. Joined-list writes and deletions cannot use this option.
- An accepted change gets a new `seq`.

Response:

```json
{
  "cursor": 57,
  "accepted": [{ "kind": "tasks", "id": "t1", "seq": 56, "revived": false }],
  "rejected": [{ "kind": "labels", "id": "l9", "reason": "conflict", "current": { "data": { "...": "..." }, "seq": 55, "updatedAt": 1796376700000 } }],
  "pull": [{ "kind": "projects", "id": "p2", "data": { "...": "..." }, "seq": 57, "updatedAt": 1796376650000 }],
  "more": false
}
```

- `pull`: records with `seq > cursor`, oldest first, at most 1,000 rows and 1 MiB of stored JSON (a larger historical record travels alone), leaving out the ones this request just accepted. `more: true` means call again with the returned `cursor` (and no `push`) to get the rest.
- `accepted[].revived`: true when the change brought back a record that another device had deleted and this one had not heard about, see [Edits That Win Over a Deletion](#edits-that-win-over-a-deletion).
- `cursor`: the highest `seq` covered by `pull` and `accepted`.

Errors use the API's error envelope: `400` for a malformed body, `401` without a valid token, `413` for too many changes.

A device can send `pairedCreate` by itself with `projectId`, `title`, the canonical Milestones `server`, `peerUserId`, and the selected task `remoteId`. Server-side creation through this action is tracked in [#347](https://github.com/host39/taskies/issues/347). The response identifies the one accepted task. A retry reports the matching record’s current sequence, and the next regular sync pulls that record. An unrelated record or tombstone is a conflict.

An authenticated device can send `pairedLink` alone to finish a selected Milestones creation. The request names the Taskies task by `id`, its current `base` and original `createdAt`, and the Milestones `server` and `remoteId`. This adds one reciprocal reference. The server preserves all other task fields and reports the current sequence when that reference is already present.

### Edits That Win Over a Deletion

The server compares records one by one. When one device deletes a project and another one edits a task in it later, the task wins and comes back alone, without its project. The server cannot repair that (it cannot read encrypted records), so the device that still has the rest puts it back (`revive` in `packages/domain/src/sync/revive.rs`, called by the sync engine for Taskies accounts):

- The project comes back with the projects above it, and the task's section too. Other tasks of the project stay deleted.
- A task that was deleted itself comes back with its time entries and files. An entry or file somebody deleted on its own stays deleted.
- A subtask whose parent stays deleted becomes a top-level task.

It works whichever device syncs first. The device that edited knows from `revived` that its task won and still has the records the server told it to delete; the device that deleted learns it from `pull` and has kept each deleted record in its outbox entry (`was`) until the deletion is confirmed. What they put back goes out as ordinary changes in a second run right after the first.

### Shared Lists

The owner of a list can share it with other accounts of the same server ([#237](https://github.com/host39/taskies/issues/237)). Everyone in the list gets it with its sections, tasks and subtasks, on all their devices, through their own regular sync.

| Role | May |
| --- | --- |
| `owner` | Do everything: change, delete and share the list, invite people, change their role and remove them |
| `editor` | Add, change, complete, move and delete the list's sections, tasks and subtasks |
| `viewer` | See them |

- **Invitations.** The owner finds an account by username or verified email address before inviting it. The server limits each owner to 20 lookups in 10 minutes (`429`, `INVITE_RATE_LIMITED`). An account can have 1,000 open invitations, at most 100 of them from one owner (`429`, `TOO_MANY_INVITATIONS`). When the device has a list key change to send, the invitation and key change commit together. The invited account sees the owner and role, and can read the list name once it can open the list key. Only the owner sees open invitations. Everyone in the list sees who joined and with which role. Editors and viewers can leave.
- **Storage.** The records stay in the owner's account. Table `list_members` holds who a list is shared with, and each request to `POST /api/v1/sync` checks the caller's role before it writes to the owner's records. A refused change is answered in `rejected` with a reason and the server's copy, like a conflict.
- **Group keys.** Before a list first syncs, its owner creates its RSAuth group through `/api/v1/lists/keys`. The account ID and list ID give every device the same group ID. Taskies reserves the ID in the same transaction that creates the group and keeps the reservation after deletion. The first invitation uses the existing key. Backups can still need that key after the list is deleted. A successful sync stores the encrypted key ring and its record checkpoints along with the records.
- **What syncs.** `pull` also carries records of the lists shared with the caller. `shares` describes only lists with another member or an open invitation, with a `group` and role for each list. Owners see `people`; joined members see `ownerName` when available. A device lets nobody make a change their role refuses.
- **Leaving a list.** When a task moves out of a list, or somebody leaves or is removed, the members' devices get those records as deletions (table `record_exits`). If the owner's device can open the list key, it submits the removal and key replacement together. A device that cannot open the key can still remove a member. An authorized device applies the key change on a later sync. The server checks for renewed invitations and memberships in the same transaction as the key change and returns `409 LIST_MEMBERS_CHANGED` if the device's cleanup is out of date. The owner's records are untouched. Changes a removed member made offline are dropped with a message.
- **What stays private.** Labels, reminders and app links of a shared task stay with the owner. The labels and reminders a member sets on a task in a shared list are not kept, nor are fields the server does not know. Attachments and time entries stay with the account that added them.
- **Limits.** The reserved Inbox ID cannot be invited, accepted, or pulled as a shared list. Only the canonical device Inbox receives local Inbox tasks. Sub-lists do not inherit their parent’s sharing, and a list has at most 50 other people. Account access mode determines whether the server can open that account's keys. Shared content can be server-readable through another participant. An accepted list keeps its verified key evidence when its owner turns on end-to-end encryption. The changed-key policy can hold access until the new key is compared. See [encrypted sharing and verified copies](./e2ee.md#shared-lists).
- **Joined lists.** A write to an existing record needs a verified origin. A missing origin triggers a conflict to protect the current record.
- **Same ids.** A record of the account's own always goes before a shared one with the same id. When two owners have one, the account gets the one in the list it joined first. For an existing record from a joined list, send its original list id as `sourceList` on every push, including moves and deletions. Omit it on new records and records of your own. A missing or mismatched origin returns a conflict with the current visible copy. Joining a list can change sequence numbers, so `base` alone cannot identify the original list. These rules also apply to encrypted lists.
- **One device, two accounts.** When the owner and a member are both signed in on a device, the list shows once, under the account that brought it first. Incoming changes cannot replace or delete a record belonging to another account or the device. Only the Home Account syncs app settings, saved filters and view options. An attachment’s file can upload once its account has confirmed the attachment record.

| Route | Purpose |
| --- | --- |
| `GET /api/v1/lists/{listId}/members` | Who is in the list |
| `GET /api/v1/list-inventories/{groupId}` | Complete, bounded encrypted member view at a single verified-list boundary |
| `POST /api/v1/lists/{listId}/people` | Find an account by username or verified email before inviting it |
| `POST /api/v1/lists/{listId}/members` | Invite the account using the lookup ID, the entered account name, the role and optional RSAuth `keys` |
| `PATCH /api/v1/lists/{listId}/members/{accountId}` | Change a role |
| `POST /api/v1/lists/{listId}/members/{accountId}/remove` | Remove someone with optional RSAuth `keys`, or leave |
| `POST /api/v1/lists/cleanup-keys` | Commit a batch of RSAuth key changes while the removed accounts still have no membership or invitation for those lists |
| `GET /api/v1/invitations` | The caller's open invitations, oldest first. A page has at most 20 of them, and at most 1 MiB of list records unless a single one is larger. `offset` leaves out those read before, and `total` counts all of them |
| `DELETE /api/v1/invitations` | Decline every open list and key invitation in one transaction |
| `POST /api/v1/invitations/{id}/accept` | Join |
| `DELETE /api/v1/invitations/{id}` | Decline |

To an account without access, a list answers `404`, as if it did not exist. Only the list owner can use the account lookup.

### Domain Rules

The device checks these fields when it opens a record. Each check reads one record:

- **Tasks:** a project, a title (not blank, at most 500 characters), notes up to 100,000 characters, priority 1 to 4, an estimate up to 1,000 hours, "before due" reminders of 1 minute to 30 days, no parent equal to the task itself, and a recurrence whose rule parses, with a due date, and a due time for minute and hour repeats.
- **Projects:** a name, a palette colour, a parent other than itself (the Inbox has none), and clean task defaults.
- **Labels, sections, saved filters:** a name (one word for labels), a palette colour, a project for sections, and a query that parses for filters.
- **Time entries:** a task, a note up to 1,000 characters, an end and a pause no earlier than the start, a pause only while the timer runs, and no negative paused time. Entries made by timers have no length limit.

Rules across records stay on the device: a parent with open subtasks cannot be completed (`tree::blockers`), subtasks share their parent's project and section, and projects form no cycles (`tree::check_project`). Devices push in any order and edit concurrently with last-writer-wins, so checking these against the stored records would refuse changes that are valid once the rest of the push or another device's changes arrive. A refused change stays on the device, which shows the reason, until it is fixed. Envelopes (end-to-end encrypted records) keep their structural checks only: the server cannot read them.

### Other Routes

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Liveness and database check |
| `GET /api/v1/sync/status` | Highest `seq` and record counts per kind, for the settings page |
| `DELETE /api/v1/records` | Delete all of the caller's records (with `{ "confirm": true }`), used when an account is reset |
| `PUT`, `GET`, `DELETE /api/v1/attachments/{id}` | Attachment files ([Attachments](#attachments)) |

### End-to-End Encryption

Devices seal the records and files for every Taskies account before sync. The account selects who can open them. See [Taskies Account Encryption](./e2ee.md).

### MCP

The API serves no MCP tools. MCP is its own app, `taskies-mcp` ([mcp.md](./mcp.md)): a sync client like the others, which pulls the records through `POST /api/v1/sync`, runs the tools on its own copy, and pushes the writes back, so every change gets a `seq` and reaches the devices. The [plugin for Copilot](./copilot.md) does the same on the person's device.

## Attachments

Taskies previews supported files inside the app. If a preview is unavailable or fails, the file details offer **Save File**. On Linux and Android, supported raster images can also be opened in another app after an explicit choice. The native handoff checks that the filename, type and file signature agree before creating a temporary copy.

A file attached to a task (issue #5) is two things: an `attachments` record that syncs like any other, and the file's bytes, which never travel inside a record.

| Field | Meaning |
| --- | --- |
| `id`, `taskId` | The attachment and its task; it belongs to the task's account and is deleted with the task |
| `name` | The file name without folders or control characters, at most 255 characters |
| `mimeType` | Lowercase `type/subtype` without parameters; `application/octet-stream` when unknown |
| `size`, `sha256` | Bytes (1 to 25 MiB) and their SHA-256 in lowercase hexadecimal |
| `createdAt`, `updatedAt` | Timestamps in milliseconds |

The rules (`taskies-domain`, `attachment`) clean names and types, cap the size at `MAX_SIZE` (25 MiB), and say which types get thumbnails (raster images, never SVG). The web app reaches them as `createAttachment`, `attachmentMaxSize` and `isPreviewable`.

On the device, Taskies saves new attachment records and their files together. Deleting an attachment or its task keeps the bytes so Undo can bring back the file. On the web, an opening tab reclaims unreferenced blobs only when it can verify that no other tab still has an open workspace. Where that check is unavailable, the device retains the files.

With a Taskies account the engine uploads a file after its record synced (no outbox entry left) and marks it in the device `meta` store as `account|blobs|id`, so each file goes up once per account. The mark goes when the attachment is deleted, so one that comes back (undo, a restored backup) uploads its file again. A file not on the device (attached on another one) is downloaded when the task panel shows it or the user saves it. Refused uploads (too large, quota) show as a warning on the account; sign-outs and lost connections fail the run as usual. CalDAV and EteSync accounts do not sync attachments: a CalDAV account's attachment records and files stay on the device, and the task panel says so. With end-to-end encryption the bytes are encrypted on the device before the upload, and the server checks only their size ([e2ee.md](./e2ee.md#attachments)).

Routes, behind the rsauth guard and scoped to the caller:

| Route | Does |
| --- | --- |
| `PUT /api/v1/attachments/{id}` | Stores the raw body for a live record of the caller. Its size and SHA-256 must match the record (an encrypted record names only the size), and `X-Content-SHA256` when sent: `400 CHECKSUM_MISMATCH`, `404` without a record, `413 ATTACHMENT_TOO_LARGE` over 25 MiB, `507 QUOTA_EXCEEDED` past `ATTACHMENTS_QUOTA_MB` |
| `GET /api/v1/attachments/{id}` | Streams the file with `Content-Disposition: attachment` and a safe file name, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. Types a browser would run (HTML, SVG, XML, scripts) go out as `application/octet-stream`. `404` while the record is deleted or the file is not uploaded |
| `DELETE /api/v1/attachments/{id}` | Deletes the caller's file (`204`, or `404`) |

Files are stored by user and the SHA-256 of the attachment id, so ids never become paths and one user cannot name another's file. The `server` binary deletes, every hour, files whose record is deleted or missing once they are older than `ATTACHMENTS_GRACE_HOURS`. The grace starts when the server accepts the attachment deletion, or when the file is written if there is no record. An undo within the grace period can restore the record with its file, even on a device that has not opened it. Storage and its variables: [env.md](./env.md#attachments).

## CalDAV

Use the final HTTPS URL of the server. Account requests refuse redirects, and CalDAV’s principal, home, calendar and resource URLs must keep the same scheme, host and effective port. A reverse proxy must publish the external HTTPS address in DAV responses. If discovery stops, correct the server address or proxy configuration and retry. Local development may use HTTP on localhost, 127.0.0.1 or [::1].

Sync requests time out after 30 seconds, or 20 seconds for WebDAV. A timeout does not confirm a write.

A CalDAV account maps each task calendar (a collection with `VTODO` in `supported-calendar-component-set`) to one Taskies project, and each `VTODO` resource to one task. The mapping and the protocol pieces are pure Rust in `packages/caldav` (crate `taskies-caldav`): iCalendar parse and print, the WebDAV XML bodies, and the sync plan. The web app reaches it through `@taskies/wasm` and does the HTTP itself with `fetch`.

| Taskies | VTODO |
| --- | --- |
| `id` | A device-local task ID maps to the VTODO `UID` in its account and calendar |
| `title`, `notes` | `SUMMARY`, `DESCRIPTION` |
| `due` (date or date and time) | `DUE` (`VALUE=DATE` or local date-time with `TZID`) |
| `start` | `DTSTART` |
| `recurrence` | `RRULE` (the subset in `docs/recurrence.md`); "repeat after completion" stays on the device, since iCalendar defines no property for it |
| `order` | `X-APPLE-SORT-ORDER` remains an integer where Taskies created the resource or the property already exists. `X-TASKIES-SORT-ORDER` preserves exact positions when the Apple value cannot represent them or the imported resource has no Apple property |
| `priority` 1 to 4 | `PRIORITY` 1, 5, 9 and absent (`1` to `4` are p1, `5` is p2, `6` to `9` are p3) |
| `labels` | `CATEGORIES` |
| `parentId` | `RELATED-TO;RELTYPE=PARENT` uses the parent’s UID in the same calendar |
| `completedAt` | `STATUS:COMPLETED` plus `COMPLETED`; open tasks `STATUS:NEEDS-ACTION` |
| `createdAt`, `updatedAt` | `CREATED`, `LAST-MODIFIED` |

Properties Taskies does not know (unsupported alarms, attendees, other apps’ `X-` properties) are kept and written back unchanged, so editing a task in Taskies never strips what another client stored. Sections, time entries, estimates and attachments have no CalDAV form and stay on the device. When a recurring task is completed, the same `VTODO` moves to its next `DUE`, it is never marked completed or duplicated.

Sync uses the collection's `sync-token` (RFC 6578 `sync-collection` REPORT) when the server offers it, and otherwise compares `getctag` and each resource's `getetag`. A task missing from an ETag listing is removed only when `calendar-multiget` confirms the resource is gone. If the listing or confirmation is incomplete, the calendar keeps its previous tasks and change marker until the next sync. A fallback pull applies at most 100 deletions. If there are more, later pulls continue from the previous change marker until the last batch. Pushes use `If-Match` with the stored ETag (or `If-None-Match: *` for new tasks); a `412` means the server copy changed, so the adapter fetches it and the later `LAST-MODIFIED` wins, as on the Taskies API.

CalDAV, EteSync, and DAVx⁵ use the same title rules. A missing or blank title appears as **Untitled Task**, and a title longer than 500 characters appears shortened. Changes to other fields keep the original title on the provider.

Browsers only reach a CalDAV server that answers CORS for the Taskies origin, allowing the methods `PROPFIND`, `PROPPATCH`, `REPORT`, `MKCALENDAR`, `GET`, `PUT` and `DELETE` and the headers `Authorization`, `Depth`, `Content-Type`, `If-Match` and `If-None-Match` (Nextcloud and Radicale need a reverse proxy rule; the settings page links to the instructions). The Tauri apps make the same requests natively, without CORS.

### Mapping Choices

| Topic | Choice |
| --- | --- |
| Unsupported `RRULE` | Kept on the server as it is and reported as `rule` (read-only): the task shows no recurrence, and a write leaves the rule alone until the user sets a supported one. A rule without a `DUE`, or a minute or hour rule without a due time, is treated the same way |
| Time zones | Timed values in another zone or in UTC are shown in the user's zone (`Mapping.zone`). A changed value keeps the form the server had (its `TZID`, UTC, or floating); a new one gets the user's zone as `TZID` and a `VTIMEZONE` listing each offset change from a year before to five years after it. Without a zone, times float. A `TZID` that is not an IANA name is read as floating |
| Labels | A category matches a label by name, ignoring case, with spaces as `-` (Taskies labels have no spaces). An unknown category makes a label with the id `caldav-<name>`, the same on every device |
| Status | `IN-PROCESS` and `CANCELLED` read as open and stay as they are while the task is open; `PERCENT-COMPLETE` becomes `100` on completion and is removed on reopening, when the resource has one |
| Overrides | `VTODO`s with `RECURRENCE-ID` are kept; the task is the one without it |
| Reminders | A new task or an explicit edit to a timed reminder writes a `DISPLAY` alarm (`VALARM`). The trigger is relative to `DTSTART` at start, or to `DUE` at or before the due time. All-day reminders depend on the device’s default time. Overdue repeats and sound modes also stay local. |
| Unchanged tasks | `write` returns the stored text byte for byte when no Taskies field differs, and `push` skips the upload |

Taskies keeps each edited trigger in the device outbox until sync completes. It marks its own display alarms with `X-TASKIES-REMINDER` and removes only a matching, unchanged Taskies alarm. A reminder-only edit preserves other components and lines byte for byte. Calendar alarms with the same supported trigger ring once on this device. Reading an alarm never copies it into the task's private reminder list.

### Adapter API

The web adapter calls `@taskies/wasm/caldav` (`packages/wasm/ts/caldav.ts`, loaded with `loadCaldav()`), does every request with `fetch`, and keeps one `SyncState` per calendar in the account's `state`, with the calendar home set (`home`). Hrefs in the state and in requests are canonical paths; `joinHref(accountUrl, href)` makes them URLs.

| Step | Request | Functions |
| --- | --- | --- |
| Discover | `PROPFIND` `Depth: 0` account URL, then principal; `Depth: 1` home set | `principalBody`, `homeBody`, `calendarsBody`, `parseMultistatus`, `principalHref`, `homeHref`, `taskCalendars`, `newSyncState` |
| Make | `MKCALENDAR` at `calendarHref(home, projectId)` for a project of the account without a calendar; on `405` (the href exists), `PROPFIND` `Depth: 0` and use it when `taskCalendars` lists it | `mkcalendarBody` (display name, `calendar-color`, `supported-calendar-component-set` `VTODO`), `calendarHref`, `errorCondition` for the warning |
| Rename | `PROPPATCH` calendar when the project's name or colour differs from the `name` and `color` the calendar was last synced with; a `207` answer is checked for refused properties | `proppatchBody` (only the changed properties), `refusedProperties` |
| Check | `PROPFIND` `Depth: 0` calendar | `calendarsBody`, `isStale` (skip the listing when false) |
| List | `REPORT` `sync-collection`, or `PROPFIND` `Depth: 1` without sync support | `syncBody`, `planSync`; `etagsBody`, `planListing`; on a 403 or 409 that `isTokenInvalid`, drop `syncToken` and report again |
| Fetch | `REPORT` `calendar-multiget` for `pull.fetch`, in batches of 100 | `multigetBody`, `parseMultistatus`, `mergePull`: store `tasks` and `labels`, delete `deleted`, clear the outbox entries in `dropped`, keep `state`; repeat the list step while `pull.more` |
| Push | `PUT` / `DELETE` per request, `If-Match` or `If-None-Match: *` as given | `planPush` (clear `unchanged`), `confirmPush` with the `ETag` header on 2xx |
| Conflict | On 412, or 404 to an `If-Match` upload: `GET` the resource | `resolveConflict`: send `retry` if present, else store `task` and `labels` if present; clear the outbox entry |

The workspace stores a local task ID for each resource in a calendar. Two calendars can use the same `UID`, even on the same account. Each task keeps its own edits, reminders and parent links. If a parent arrives later, sync preserves the child’s `RELATED-TO` value until it can resolve the parent in that calendar.

The account stores each binding with the resource href and wire UID. A new import receives a fresh local ID. For a task created on the device, sync saves a separate UID before the first upload and reuses it on retry or undo. When a binding is missing, the device requests the resource again and holds any edit with an uncertain target.

Moving a task to another calendar in the account preserves both IDs. If the destination already contains that UID, sync leaves both resources in place and keeps the move queued.

A single `403` response for an entry in a multiget leaves its stored task and any queued edit in place. The adapter saves the href with the calendar, advances the marker for the other entries and retries the refused entry at the next sync even if that marker is unchanged. The warning names the list and entry. Missing, duplicate or temporary error responses still fail the pull for that calendar. Other calendars can finish independently.

`Mapping` carries the project of the calendar, the user's IANA zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`), every label, and the clock. `readTask` and `writeTask` are there for single resources (a `GET` after a 412, tests).

### Testing Against a Server

`apps/web/tests/sync/caldav.live.test.ts` drives the real adapter with real `fetch` against a CalDAV server: discovery, `MKCALENDAR` from a project, `PROPPATCH` when it is renamed and recoloured, push and pull, edits by another client (unknown `X-` properties and `VALARM` survive), recurring completion (the `DUE` moves, never `STATUS:COMPLETED`), a `412` between pull and push, deletes both ways, a delete against an edit, an undo, lost answers, the `sync-token` and the `getctag` paths, all-day, timed and `TZID` dues, categories and `RELATED-TO`. It is skipped unless the three variables are set, and each test makes and removes its own calendar, so use a throwaway account.

```sh
CALDAV_TEST_URL=https://dav.example.com/dav/ CALDAV_TEST_USER=me CALDAV_TEST_PASSWORD=app-password make test-caldav
```

`apps/web/tests/support/caldav-servers.sh` starts Radicale and Xandikos on localhost with throwaway storage (no Docker; `python3 -m venv /tmp/rad && /tmp/rad/bin/pip install radicale xandikos`, or `RAD_BIN=<venv>/bin`) and prints the variables to use for each (`--background` leaves them running, as CI does). Both pass the suite, and CI runs it against both.

After an expired CalDAV sync token, Taskies reads the full collection again. It waits for the final page and asks the server to confirm each missing resource before removing the device copy.

## EteSync

An EteSync account signs in to an Etebase server (EteSync 2.0: the hosted service or a self-hosted [Etebase server](https://github.com/etesync/server)). Everything on it is end-to-end encrypted by the protocol itself: the server stores only ciphertext, so it works beside Taskies end-to-end encryption. Each task list (a collection of type `etebase.vtodo`, the kind EteSync's own apps and its DAV bridge use) is a project, and each task an item holding a `VTODO`, so tasks made in the EteSync apps show up in Taskies and back.

The protocol is ported to pure Rust in `packages/etesync` (crate `taskies-etesync`) on RustCrypto, with no libsodium: Argon2id for the main key, BLAKE2b key derivation and MACs, XChaCha20-Poly1305, Ed25519 to sign the login challenge, MessagePack bodies. Its tests check the known answers of etebase-rs. The web app loads it as `@taskies/wasm/etesync`, a module of its own, and the adapter (`apps/web/src/sync/etesync.ts`) does the HTTP. The `VTODO` mapping, merge, push and conflict rules are CalDAV's (`@taskies/wasm/caldav`): an item's uid stands for the href and its revision for the ETag.

| Step | Request | Functions |
| --- | --- | --- |
| Sign in | `POST authentication/login_challenge/`, then `login/` with the challenge signed by the key pair of the main key. A user the server knows but has not set up (`user_not_init`) is set up with `signup/`, as EteSync's apps do | `challengeBody`, `mainKey` (in the passphrase worker), `loginBody`, `readLogin`, `signupBody` |
| Lists | `POST collection/list_multi/?stoken=` for `etebase.vtodo`, page by page | `listBody`, `readLists` |
| New list | `POST collection/` for a project without one | `createList` |
| Rename | `POST collection/<uid>/item/transaction/` with the list's own item | `updateList` |
| Pull | `GET collection/<uid>/item/?stoken=`, page by page | `readItems`, then CalDAV's `mergePull` |
| Push | `POST collection/<uid>/item/transaction/`, one item each, with the revision it replaces; a new task gets a random item uid | `itemBody`, CalDAV's `planPush` and `confirmPush` |
| Conflict | On `409`, `GET collection/<uid>/item/<item>/` | `readItem`, CalDAV's `resolveConflict` |

Rules:

- **Secrets.** The password is stretched with Argon2id (256 MiB) in a worker and never stored. The secret store keeps the session: the token, the main key and the account key. When the token expires, the next run signs in again with the main key, without the password; a changed password asks for it again.
- **Not synced.** Sections, time entries and attachments stay on the device, as with CalDAV; labels travel as `CATEGORIES`. A list another user shared read-only syncs down; changes to its tasks stay on the device with a warning.
- **CORS.** Etebase servers answer CORS for any origin, so the browser reaches them directly.

`apps/web/tests/sync/etesync.live.test.ts` signs up users on a real server and syncs two devices through it: sign-in, lists, an edit, a deletion, a rename, a conflict, a delete against an edit, an undo, a lost answer and a renewed session. It is skipped unless `ETESYNC_TEST_URL` is set; CI runs it against the `etesync/test-server` image, which allows signup.

```sh
docker run -d -p 3735:3735 etesync/test-server:0.15.0
ETESYNC_TEST_URL=http://localhost:3735 make test-etesync
```

## WebDAV

In **Settings → Accounts → Add Account → WebDAV**, enter an existing dedicated folder URL and the server credentials. The connection requires HTTPS outside localhost, writable Class 2 WebDAV, an exclusive folder lock, strong ETags and conditional requests. In a browser, allow the app origin, methods `GET`, `PUT`, `LOCK` and `UNLOCK`, and request headers `Authorization`, `Content-Type`, `Depth`, `If`, `If-Match`, `If-None-Match`, `Lock-Token` and `Timeout`. Expose `ETag` and `Lock-Token` in responses.

Taskies stores the dataset in `taskies-sync-v1.json`. It tracks deletions and record revisions, holds the folder lock while publishing writes and uses HTTP preconditions. Before replacing the current revision it saves the preceding one as `taskies-sync-recovery.json`. If the current file disappears, rolls back or is malformed, sync pauses with pending changes intact. Restore the current file from server backup or use the preceding revision when it matches the last confirmed revision on the device. Keep both versions of conflicted records by retaining the pending local version and leaving the server version intact. To compare both versions, keep the local project and connect in another browser profile or on another device. When reconnecting after restoring a backup, sync pauses if the same records are already saved in a different local source.

Attachment bytes live alongside the document and are checked against their SHA-256 when downloaded. Deleted attachments lose their metadata, but the server's old blob files are retained. The data on the server is readable by users with access to the folder. The JSON document is limited to 32 MiB.

The live suite under `apps/web/tests/sync` creates and removes per-test folders. It covers separate devices, recurring tasks, attachments, concurrent writes and recovery from an interrupted write:

```sh
python3 -m venv /tmp/taskies-webdav
/tmp/taskies-webdav/bin/pip install WsgiDAV==4.3.3 cheroot==11.1.2
PATH="/tmp/taskies-webdav/bin:$PATH" bash apps/web/tests/support/webdav-server.sh
```

The WebDAV suite also checks both backends in one workspace when `CALDAV_TEST_URL`,
`CALDAV_TEST_USER` and `CALDAV_TEST_PASSWORD` point at the disposable Radicale server.

## DAVx⁵ on Android

Install DAVx⁵ and OpenTasks or jtx Board. Turn on task sync for the list in DAVx⁵. In **Settings → Accounts → Add Account → DAVx⁵**, grant provider access and choose a list. For jtx Board, choose the DAVx⁵ Android account first. Each connection creates a Taskies project for that existing list. DAVx⁵ manages the connection to the CalDAV server.

The Android provider shares the title, notes, priority, dates, completion and recurrence. Sections, hierarchy, Taskies-specific recurrence options, time entries and attachments remain on the device. If the provider refuses access, loses the list or has a newer version of a locally edited task, pending local data remains in Taskies. A start-only repeating task keeps its provider rule when other fields change. OpenTasks requires both dates on a single task to be all-day or both timed. An edit that mixes them stays queued with a warning while other tasks continue to sync. Remove the connection in Accounts to stop using a list. Creating or moving a whole project into DAVx⁵ is unavailable.

The web test suite exercises the sync engine against a simulated Android provider. Native fixtures live in `apps/apk/tests/android` and exercise the OpenTasks and jtx Board content-provider contracts.

## Retention and Recovery

What happens to records and files when something goes wrong, per backend. The live suites below check it with whole records, and with file bytes where the backend stores files. Restores, several accounts and restarts are the engine's work, the same for every backend, and are checked against the Taskies API.

Run `bash apps/web/tests/support/taskies-server.sh --restore` to exercise PostgreSQL backup recovery using a disposable database. The test distinguishes missing records from surviving edits, tombstones, and records of joined lists.

| Situation | Taskies API | CalDAV | EteSync | WebDAV |
| --- | --- | --- | --- | --- |
| Offline, restart, reconnect | Changes and files wait in the outbox and go out at the next sync | Same, without files | Same, without files | Same as Taskies |
| The answer to a write is lost | Sent again; no duplicate, and a newer edit made meanwhile wins | Same | Same | Recognised as done; a newer edit made meanwhile is kept as a conflict |
| Two devices edit one record | The later change wins, whichever syncs first | The later change wins | The later change wins | Neither is dropped: the change stays pending on the device and the server keeps its version |
| One deletes, another edits | The later of the two wins, and a task that wins [brings back what it needs](#edits-that-win-over-a-deletion) | The edit wins | The edit wins | Kept as a conflict, as above |
| Undo of a synced delete | The record and its file are back on every device | The task is back; properties only other clients use are not | The task is back | The record and its file are back |
| Fresh device | Every record and file | The fields a `VTODO` holds | The fields a `VTODO` holds | Every record and file |
| Restore of a backup | Goes out like any change, and every device follows | Same, for tasks | Same, for tasks | Same as Taskies |
| Several accounts on one device | Each server gets only its own projects | Same | Same | Same |
| Encryption turned on or off | Every record and file is rewritten; changes made offline meanwhile go out once the device is unlocked | Not offered | Always encrypted | Not offered |

| Suite in `apps/web/tests/sync` | Server | Run it |
| --- | --- | --- |
| `taskies.live.test.ts` | This checkout's API on a database, port and folders of its own, removed afterwards | `make test-sync` (needs Postgres and `psql`; `DB_*` as in `apps/api/.env.sample`) |
| `caldav.live.test.ts` | Radicale and Xandikos | [Testing Against a Server](#testing-against-a-server) |
| `etesync.live.test.ts` | Etebase | [EteSync](#etesync) |
| `webdav.live.test.ts` | WsgiDAV | [WebDAV](#webdav) |

CI runs all four. DAVx⁵ needs an Android device ([#4](https://github.com/host39/taskies/issues/4)).

## Not Yet

For EteSync: sections, attachments and time entries (no form in a `VTODO`), and list colours read from the server. For CalDAV: renaming or recolouring a calendar in another client does not change its project, and deleting a project leaves its emptied calendar on the server. For attachments: chunked or resumable uploads (files are sent whole, up to 25 MiB), and server-made thumbnails.
