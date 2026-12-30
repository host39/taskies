# Data on the Server

Every Taskies account uses the same [encrypted storage format](./e2ee.md) for synced content. By default the account allows the server to open it for authorized work. **Only My Devices** restricts opening to a device with an unlock method. [RSAuth documents its separate account, session and vault records](https://github.com/atb00ker/rsauth/blob/main/docs/server-data.md).

## Sealed Content

| Record or file | Content |
| --- | --- |
| Task | Title, notes, project and parent references, dates, recurrence, labels, reminders, priority, estimate, completion and linked apps |
| Project and section | Names, placement, colors, defaults, ordering and linked apps |
| Label and filter | Names, colors, queries, ordering and options |
| Settings and views | Settings, ordering and view options |
| Time entry | Task reference, start, end, pauses and note |
| Attachment record | Name, media type, original size, original checksum and task reference |
| Attachment file | File bytes, stored in the operator's attachment directory or object storage |

Every non-Inbox list uses a group envelope for content that members can see. An account envelope protects any owner fields. Labels, reminders, linked apps and occurrence receipts can be private to the owner.

For accounts that allow server access, authenticated Milestones requests open the relevant account records and private lists. RSAuth checks that the account and vault still allow the job in the same PostgreSQL transaction that saves the edit. The job uses a private list's current key to seal its edits and releases the key when the request ends. Shared lists remain closed to these requests. Task links, occurrence receipts and any saved deletion proof stay sealed in storage.

## Readable Metadata

| Field | Purpose |
| --- | --- |
| Account ID, record kind and record ID | Identify records and enforce ownership |
| Record sequence, timestamps and tombstones | Identify updates and deletions for sync |
| Key ID, envelope and file sizes | Route sealed content and enforce limits |
| List and group IDs, roles, invitation addresses and membership times | Route shared records and enforce access |
| Stored file checksum | Validate transmission of the sealed bytes |
| Backup schedule, counts and sizes | Schedule archives and list available backups |

Record IDs normally contain opaque identifiers. The original task and list identities used to recognize an imported copy are sealed in those records. File names and media types for the user's attachment remain in the sealed attachment record.

Taskies reserves a list's group ID for the lifetime of the owner vault. Starting over removes the old list records, memberships, and reservations in the same database transaction. An imported list copy gets a fresh list and group ID.

## Copies and Other Services

- Server backups hold sealed Taskies content. Store the database and [the server key](./env.md#authentication) separately and retain both for disaster recovery.
- Local backup exports use the [local backup format](./backup.md). Choose a backup password to protect the export.
- A device can send content to a calendar account or linked service when you set it up. The [AI helper](./assistant.md) relays the task context it needs to the configured provider, and an authorized MCP client can read the tasks requested by its tools.
- The HTTP request log records method, path, status and duration. It omits bodies and queries.
