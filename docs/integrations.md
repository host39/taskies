# Optional App Links

This is the contract for #148. Each API runs with its own database and RSAuth accounts. A fresh installation needs no other app, shared identity provider, web build or web server. A native client can use the APIs directly. Operators may point independent accounts at one OpenID Connect provider where supported.

## Connect Habits

This link requires a Habits deployment that offers the compatible Taskies link API. Support for [encrypted Habits accounts](https://github.com/host39/habits/issues/99) is tracked in Habits.

Enable `TASKIES_LINKS_ENABLED=true` on the Habits API. For browsers, allow the exact Taskies origin on that API. In Taskies, sign in to a Taskies server, then select Settings → Connected Apps → Connect Habits. Enter the Habits API base, then sign in to the Habits account with any [method the server offers](#sign-in-methods). Select a habit and a project. Repeat pairing on each device that should run the link.

The device caches Habits records and pending completions alongside its separate session. Only selected habits become tasks. Pause stops transfers and keeps the queue. Resume before completing a linked task. Unlink removes the references and leaves a plain task. Forgetting the connection locally discards pending changes and leaves remote records untouched. Open in Habits needs a handler for the habit URL. Neither sync nor sign-in needs web assets on either server.

## Connect Milestones

Enable the Taskies link on the Milestones API and allow the Taskies origin there, as for Habits. In Taskies, select **My Devices and the Server** under **Who Can Open My Data**. Milestones edits need Taskies server access. Select Settings → Connected Apps → Connect Milestones, enter the API base and sign in. "Choose What to Link" lists the projects and tasks to link or create. The sign-in stays in memory until the first link is saved, so restarting the app before that asks for it again. "Sign In to Milestones Again" renews the session of every link of the account.

## Sign-In Methods

A linked app signs in with the same screen as a Taskies account and offers what its `GET /api/auth/setup` reports, including second steps, password recovery and OpenID Connect. It never creates an account or sets the server up. An account that waits for approval signs in again once approved.

| Method | What a linked app needs |
| --- | --- |
| Password, email code | Nothing more. Type the code from the mail in Taskies, because the mail's link opens the other app. |
| OpenID Connect | List the redirect URIs of Taskies ([env.md](env.md#openid-connect)) at the provider for the linked app's client too: `<Taskies web app>/auth/callback`, `http://127.0.0.1/callback` for the desktop app and `<Taskies API>/api/oidc/app` for the phone apps. The provider must also allow the Taskies origin on its token endpoint. |
| Passkey, security key | The browser accepts a key only where the linked app's relying party ID covers the Taskies hostname and the linked app allows the Taskies origin. |
| Forward auth | Only where both apps share one origin. |

## Paired API Test

Use two disposable, empty databases with migrated schemas. Start password-enabled Taskies and Habits APIs on loopback ports 3000 and 3001 respectively, with Taskies links enabled in Habits. Set `LINKS_TEST_TASKIES_SETUP_TOKEN` and `LINKS_TEST_HABITS_SETUP_TOKEN` privately to their respective first-user tokens. After `make wasm`, run `LINKS_TEST_DISPOSABLE=1 pnpm --filter @taskies/web test links.live.test.ts`. This creates the first accounts and writes test records. It skips by default.

`milestones.live.test.ts` does the same with Milestones on port 3002, all its Taskies settings on and its token in `LINKS_TEST_MILESTONES_SETUP_TOKEN`. Start each run from empty databases.

## Connection and Consent

1. Links start off. Install and explicitly enable the integration on the peer API and enable it for a specific Taskies API account on the device. Never discover servers from records, LAN scans, environment defaults or backups. With either app absent or the link off, ordinary operation generates no cross-app traffic.
2. On explicit setup, the person supplies the enabled peer's API base. Require HTTPS except for loopback development. Reject credentials, queries and fragments. Normalize the origin and remove trailing slashes while retaining a deployment path. Confirm the operator has enabled the peer. On explicit pairing, verify the enabled capability at `GET /api/v1/links/taskies` before sign-in. Require the expected app name and enabled state. A generic RSAuth server is insufficient.
3. Use the methods advertised by `GET /api/auth/setup`. Sign in to the peer separately. Only the device initiating the link holds its bearer session, in `secrets`. Never sync, export, log or embed tokens in URLs. A 401 signs out that link. Require the same peer account to resume it.
4. Taskies devices coordinate their links and send requests to both APIs. Each API authenticates requests and applies them to records in its own database. Browser deployments allow the exact client origin through CORS, including authorization and JSON preflight. Native clients use their existing network adapter. Never follow redirects with credentials.
5. Mark every peer sync request with `X-Taskies-Link: 1`. Allow that header in preflight. The peer checks its opt-in on every marked exchange and refuses disabled links. Never retry as ordinary sync. Revocation stops further runs. A local pause stops scheduling and cancels outstanding requests. A network outage leaves local work usable and pending changes intact. Only an enabled link retries. Show status and errors separately from account sync.

Taskies encrypts every account. For **My Devices and the Server**, the Taskies API can open account records and private lists for an authenticated Milestones link request, check its link and revisions, and seal the resulting edit for sync. Tasks in shared lists stay outside these requests. Switching to **Only My Devices** pauses Milestones writes and keeps the existing tasks and links. Habits projections run on an open device after successful sync. The device checks its session before exchanging changes and cancels active transfers on unlink, subject change or loss of access.

## Identity and Sync

Use the [sync protocol](sync.md) at `POST /api/v1/sync`. After ordinary account sync, run enabled links independently with bounded requests and timeouts. One failing peer cannot block an account or another link. Reuse the runner on the web and in native sync runs, including desktop tray runs. On Android this also runs while the app is closed ([Android Background Sync](sync.md#android-background-sync)).

- Persist a separate cursor, pending changes and remote revisions per device, Taskies account, peer app, normalized server and peer account. Never sync these as task data. Validate the response before committing progress. Drain `more` pages in order. A non-advancing page with `more` is an error.
- Send at most 500 changes per request. Preserve `base`, `updatedAt`, ID and payload across retries. For ordinary records a matching base wins. Otherwise the later millisecond timestamp wins, with ties going to the stored version. Apply accepted sequences, conflict winners and pulls, including null tombstones. Surface invalid changes. Never echo a pull as a new user action.
- Both records carry `links: [{ app, server, id }]` pointing to the other record. Use `taskies`, `habits` or `milestones` and the peer's original ID. Deduplicate identical triples. Validate on device and API. Keep other links and unmapped fields intact. A link grants no access. Never connect to a URL supplied by synced data.
- Bind a given peer app and server to one peer account per Taskies account. Each device verifies both authenticated account IDs and servers against the pairing before exchanging records. Conflicting bindings stop the run. A synced reference alone cannot select a peer account. For a new Taskies record use the app name, a hyphen and the lowercase SHA-256 hex digest of the UTF-8 compact JSON array `[taskiesServer, taskiesUserId, server, peerUserId, kind, id]`. A Milestones task created by the authenticated Taskies account uses `[taskiesUserId, server, peerUserId, "tasks", id]` within that account’s record storage. These identities use normalized servers, stable account subjects and the remote collection name. This keeps `habits-` and `milestones-` IDs within 200 characters even at the peer's length limit. Two devices converge on the same record. Never overwrite an unrelated record.
- Require exact `base` equality on peer link edits and scheduled completion writes, including undo. A null base means create only. Return the current record on mismatch, even if the client's timestamp is newer. Reapply only the link delta to a fresh record. Never replay a stale event over a tombstone. On unlink, finish pending changes and remove only the matching references on both sides. Retain the records and history. Keep a plain Taskies task. If the peer is unreachable, distinguish unfinished cleanup from a completed unlink. A local disconnect must work without the peer and must not schedule later traffic.

## Habits

The person selects habits and a Taskies project. Habits owns the name, schedule and completion history. Taskies owns project placement, notes, labels and reminders. Pull renames, effective schedule changes and corrections. An archived or removed habit stops generating due work. Never delete its task as a side effect.

Use the latest schedule with `starts` at or before each local calendar date. Use the same rule offline in the Rust domain and WebAssembly. Recompute from today or the first start, whichever is later, without a backlog. A recurring task stays open.

| Cadence | Canonical RRULE | Next Date |
| --- | --- | --- |
| Daily | `FREQ=DAILY` | Each day |
| Alternate or custom | `FREQ=DAILY;INTERVAL=N` | Every N days from the start, 2 through 365. Use daily for 1 |
| Selected weekdays | `FREQ=WEEKLY;BYDAY=MO,FR,SU` | Selected days in Monday-first order |
| Flexible weekly | `FREQ=WEEKLY` | Each eligible day until the weekly target is met, then next Monday |

For flexible weeks, count distinct completed days since Monday within the current uninterrupted weekly schedule. Apply each date's own target and daily count. Credit at most once per date and only while below that date's target. The RRULE alone cannot express this quota.

A scheduled day stays due until `perDay` events have been recorded. Both clients use the first free scheduled slot, numbered from 1. Its event ID is `occurrence-` plus lowercase SHA-256 hex of UTF-8 compact JSON `[habitId, day, slot]` within the Habits account. Use the local `YYYY-MM-DD` date and an integer slot. Never renumber surviving events. Extra voluntary logs have independent IDs. Store `{ id, habitId, day, recordedAt }` with the original RFC 3339 instant. Save the pending event and local task change together. Replaying a slot yields one event. Recompute from accepted, pending and pulled events by ID. An undo removes that event. A deliberate re-add uses the tombstone revision.

## Planning Field Map

The table describes field mappings for #128. Goals stay in Milestones. A single task or subtask can be linked to an existing Taskies task, or you can choose a Taskies project and confirm **Create and Link Task**. The created task starts with the selected Milestones title and reciprocal links. After an interrupted request, **Recover Milestones Link** finishes the same creation. Disconnecting removes the references and leaves the task in its project.

| Field | Mapping and Ownership |
| --- | --- |
| Title and notes | Two-way text, preserve line breaks |
| Priority | Map highest through none to Taskies 1 through 4, preserve unknown values at source |
| Labels | Map by linked identity, keep unrelated labels |
| Start and due | Preserve date-only values and local date/time precision. Leave absent dates unset |
| Completed | Mirror one-off completion and reopening both ways |
| Subtasks | Link parent and child separately. Keep the remote parent when sending one child alone |
| Recurrence | Exchange supported RRULEs and advance the same item. Send one completion per occurrence for last completion and count |
| Time entries | Send Taskies entries by ID with start, end, paused duration and note. Keep edits and deletions tied to that ID |
| Local fields | Preserve Taskies sections, reminders and reminder mode, and Milestones custom fields, estimates, iterations and dependencies |

A Milestones client with a separately enabled Habits link reads total and last completion directly from Habits. Dates, frequency, streaks and history stay in Habits. Without that link, use only the last completion and count from Taskies.

Use **Link Another Task** to select additional pairs within the same two accounts. Choose a linked task to refresh, sync or unlink that pair. Each pair keeps its own progress, so a failed update can be retried without resetting the other pairs.

If the Milestones server enables task creation, preview its projects, select a synced Taskies task and a Milestones project, and confirm **Create and Link in Milestones**. The new Milestones task starts with the selected title. **Recover Milestones Link** completes an interrupted creation for the same task. Disconnecting leaves both app items in place.

For a selected pair without a Habits link, use **Sync Title** from Taskies to agree on the first shared title. Later one-sided edits carry to the other app at the next account sync. If both titles change to different values, open the link and choose which one to keep. Each app checks the selected record's current sequence and preserves its other fields. A disconnected device can recover an accepted edit after reconnecting.

Use **Sync Notes** to agree on a selected task’s original notes text. Later one-sided edits sync at the next account sync. If both sides diverge, choose which text to keep. This preserves Markdown source, spaces, and line breaks verbatim. Each app keeps its own attachments. Notes exceeding the shared editor limit of 10,000 UTF-16 code units, or containing invalid text, stay where they were entered.

For a selected task without a Habits link, **Sync Dates** and **Sync Priority** establish independent planning baselines. Later one-sided changes sync automatically, with an explicit choice after divergent edits. A date pair can be synced when the Taskies dates are date-only and the task does not repeat. Taskies times and recurring schedules remain local. Milestones Urgent, High and Medium map to Taskies 1, 2 and 3. Milestones Low and Taskies No Priority stay in their respective apps and are shown as unsupported.

Use **Pair Selected Projects** to choose an owned project in each app. The pairing is saved on the current Taskies device. **Review Project Tasks** lists current tasks and subtasks from the selected Milestones project. Choose each item to add. Newly created copies are standalone and leave the source task and its parent unchanged. Existing task links can join the pairing from their link settings. Items moved outside either paired project stop syncing under the pairing. **Keep as Standalone Link** removes one item from the pairing and keeps its reciprocal link. **Remove Project Pairing** keeps both projects, their tasks and all individual links. Admitted tasks do not use deletion sync.

The paired-project settings show both project IDs and the Milestones server, with the time this device last confirmed an update to an admitted task. Project previews, successful no-op checks, and updates to standalone pairs leave that time unchanged. Removing the project pairing clears its status and keeps the individual links.

If the Milestones server enables deletion sync, use **Enable Deletion Sync** to review both linked leaf tasks. At the next sync, an accepted deletion can remove the task in the other app at its reviewed revision. A newer revision, missing reference, tombstone without revision evidence, or parent or project cascade cannot delete the other task. Use **Review Deletion Sync** while both tasks exist to review their current revisions. **Unlink This Task** keeps the records in both apps.

Use **Sync Completion** to agree on the status of a linked one-off leaf task. After agreement, one-sided completion and reopening reach the other app at the next account sync when both servers support paired completion writes. Both writes use the observed destination revision. A stale write requires a fresh choice, and retries recover accepted changes without adding a second completion. Habits links, recurring tasks, and any change that would affect subtasks are excluded.

Use **Enable Time Sync** on a linked task to share its recorded Taskies sessions, pauses and notes. Taskies sends one complete snapshot at a time, so corrections and removals replace the previous copy. Milestones shows imported elapsed time separately from its editable tracked minutes and estimates. Running timers show their state in Milestones and count toward elapsed time after they stop. If a task has more than 250 entries, the device reports that the snapshot is too large and keeps the previous import. **Stop Time Sync** keeps the last import. Unlinking removes the imported copy. These derived entries stay outside Milestones portable backups and can sync again from Taskies.

For a selected recurring task without subtasks or a Habits link, Taskies records completions and the latest undo while connected to its account. Its `POST /api/v1/tasks/{id}/occurrence` takes the current task sequence and one operation ID. The account commits the new dates and receipt together. A retried operation returns its accepted receipt or the current sequence and summary. Once the device verifies both accounts and references, it forwards the summary with an exact Milestones base. Milestones displays the next day, last completion and total in the task's Taskies section. It stores the latest summary and keeps the plan's own dates.

## Navigation and Open Questions

Build navigation from the configured peer and an encoded record ID only on a user action. Taskies uses `?task=<id>`. Habits uses `/habits/{id}`. Milestones uses `/#/tasks/{id}` for a task or subtask. The Milestones web app opens the item with its project and parent context after sign-in. Prefer a registered native app link where available. A missing web UI must never prevent API sync.

| Question | Recommendation |
| --- | --- |
| What if a peer cannot represent a recurrence? | Explain the mismatch and keep that record independent. Never approximate dates |
| How should automatic project membership handle a task created or moved into a paired project? | Choose whether the task joins automatically and where to place its subtasks before enabling whole-project sync. |
| What happens when a task, parent or project leaves the paired scope? | Decide whether to retain or unlink a peer copy. Keep deletion separately authorized by an exact reviewed leaf tombstone. |
| Can encrypted accounts share a subset? | Keep linking off. Revisit only with a separate explicit disclosure design |
