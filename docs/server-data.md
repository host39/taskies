# Data on the Server

What a Taskies server stores, field by field, and what [end-to-end encryption](./e2ee.md) covers. This page follows the schema and the code as of December 2026. Accounts, sessions and keys are in [RSAuth's page](https://github.com/atb00ker/rsauth/blob/main/docs/server-data.md).

Encryption is a switch for the whole account and off by default. "Encrypted" below means sealed on the device with a key that the server never has.

## Where Data Is

| Place | Content |
| --- | --- |
| PostgreSQL, `records` | Everything a person writes, one row for each thing |
| PostgreSQL, `list_members`, `record_exits` | Who shares which list, and what left whose view |
| PostgreSQL, `backup_settings`, `backups` | The schedule and the list of server backups |
| PostgreSQL, `auth` schema | Accounts, sessions and vaults |
| `ATTACHMENTS_DIR` or S3 | Attached files, under the account's id and a hash of the attachment's id |
| `BACKUP_DIR` | Server backups, encrypted to the operator's `age` key |

## Fields

A row of `records` has its content in `data`. Without encryption that is readable JSON. With encryption it is the id of the key and one sealed value, so every field in this table is encrypted.

| Kind | Fields in `data` | Encryption off | Encryption on |
| --- | --- | --- | --- |
| Task | Title, notes, project, section, parent, due, start, recurrence, priority, labels, reminders and their mode, estimate, completion, order, links to other apps, last completed occurrence, times | Readable | Encrypted |
| Project | Name, parent, color, defaults, order, inbox, links, times | Readable | Encrypted |
| Section | Name, project, order, times | Readable | Encrypted |
| Label | Name, color, order, links, times | Readable | Encrypted |
| Filter | Name, query, color, favorite, order, options | Readable | Encrypted |
| View | Order and options | Readable | Encrypted |
| Settings | All | Readable | Encrypted |
| Time entry | Task, start, end, pauses, note, times | Readable | Encrypted |
| Attachment | Name, type, size, checksum, task, times | Readable | Encrypted |
| Attached file | Its bytes | Readable | Encrypted |

In a shared encrypted list, the group's key seals a task for everybody. Labels, reminders, links and the occurrence receipt are sealed apart, for the owner alone.

## Fields That Are Never Encrypted

| Field | Why the server needs it | What it tells |
| --- | --- | --- |
| `user_id`, `kind`, `id` | Finds, orders and checks records | How many tasks, projects, time entries and so on an account has |
| `seq`, `created_at`, `updated_at` | Sync sends what changed since the last time | When a person works |
| A missing `data` | Other devices have to learn of a deletion | That something was deleted, and when |
| Id of the key, size of the content | Refuses content under a replaced key | About how long a text is, in steps of 256 bytes. The size of an attached file is exact |
| `list_id`, `group_id` | Delivers a shared list to its members | Which records are in the same shared list |
| `list_members`: owner, member, role, times | Decides who may read and write | Who works with whom |
| `list_members.invited_as` | Shows the owner whom they invited | The username or email address that the owner typed |
| `paired_deletion` | Proves to Milestones that a linked task was deleted here | Address of the Milestones server, the linked id and the parent task |
| `backup_settings`, `backups` | The server makes backups on time | Schedule, time zone, sizes and counts for each kind |

Ids are random, with exceptions. `inbox`, `settings` and `today` are fixed. A label that came from CalDAV has the id `caldav-<name>`, which contains its name and stays readable after encryption is turned on.

## Where End-to-End Encryption Does Not Apply

| Case | Why |
| --- | --- |
| CalDAV and WebDAV clients | They read plain calendar data. An account has either them or encryption |
| Links with Milestones and Habits | The other server would have to read the task |
| Lists shared with somebody without encryption | That person has no key |
| The [AI helper](./assistant.md) | The question and the tasks it needs pass through the server to the AI provider. Both can read them, also for an encrypted account. Taskies does not store them |
| An [MCP server](./mcp.md) that somebody else runs | It is a client with the account's key. Whoever runs it can read what it reads |
| Sign-in, mail and administration | The server does these before anybody unlocks |

## Leftovers and Copies

- **Server backups** hold an encrypted account's records as they are in the database, still sealed. A backup from before encryption was turned on holds them readable for whoever has the operator's `age` key, until retention or a person deletes it.
- **Database dumps, write-ahead logs and unused space** in PostgreSQL can hold earlier readable versions until they expire or are overwritten.
- **Deleted linked tasks** keep `paired_deletion`. Turning encryption on does not clear it.
- **The request log** has the method, path, status and duration of each request, never a body or query.

## Differences From the Design

Found while writing this page and not changed.

1. `paired_deletion` stays readable in an encrypted account. [What the server sees](./e2ee.md) does not list it.
2. Neither [the encryption page](./e2ee.md) nor the settings say that earlier server backups stay readable for the operator.
3. `invited_as` keeps what the owner typed, also after the invitation was accepted.
