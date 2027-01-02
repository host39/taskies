# Backup and Restore

Backups (issue #11) are ZIP files with the data as readable JSON, optionally encrypted as a whole with a password. The format and its rules live in `packages/backup` (crate `taskies-backup`): bytes in, bytes out, no filesystem and no network, so the web app, the desktop and mobile apps, and the server all read and write the same files. The web app reaches it through `@taskies/wasm/backup`, a WebAssembly module of its own that loads only on the settings page (see [Size](#size)).

## Files

| Name | Content |
| --- | --- |
| `taskies-backup-YYYY-MM-DD.zip` | A backup; the date is the local date it was written |
| `taskies-backup-YYYY-MM-DD.zip.age` | The same ZIP, encrypted with a password ([Encryption](#encryption)) |

Inside the ZIP:

```text
taskies-backup-2026-12-04.zip
├── manifest.json        format, version, app version, created at, counts, checksums
├── data.json            every collection, pretty printed
└── attachments/
    └── <id>.<ext>       one file per attachment
```

`manifest.json` and `data.json` are compressed (deflate); attachments that are images are stored as they are.

## Manifest

```json
{
  "format": "taskies-backup",
  "version": 1,
  "app": "0.0.0",
  "createdAt": "2026-12-04T09:30:00Z",
  "projects": null,
  "counts": {
    "filters": 1,
    "labels": 1,
    "projects": 4,
    "sections": 1,
    "tasks": 5,
    "timeEntries": 2,
    "views": 1
  },
  "data": { "path": "data.json", "size": 4383, "sha256": "19d65b..." },
  "attachments": [
    {
      "id": "photo-1",
      "name": "Boiler.PNG",
      "mimeType": "image/png",
      "path": "attachments/photo-1.png",
      "size": 8,
      "sha256": "cc1cdc..."
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `format` | Always `taskies-backup`; any other value means the file is not a Taskies backup |
| `version` | The backup format version, 1 so far ([Versions](#versions)) |
| `app` | The version of the app that wrote it |
| `createdAt` | When it was written, ISO 8601 in UTC |
| `projects` | The project ids a partial backup was limited to, or `null` for everything |
| `counts` | Rows in each collection of `data.json` |
| `data` | Path, size in bytes, and SHA-256 (lowercase hex) of `data.json` |
| `attachments` | Per attachment: id, original file name, MIME type, path, size, SHA-256 |

## Data

`data.json` holds one array per collection, with the same camelCase field names as the domain types in `packages/domain/src/model` (`Task`, `Project`, `Section`, `Label`, `SavedFilter`, `TimeEntry`) and the web store's view settings:

| Collection | Rows |
| --- | --- |
| `projects` | Projects, sub-projects (`parentId`), the Inbox (`inbox: true`), and per-project task defaults |
| `sections` | Sections of a project |
| `labels` | Labels; tasks refer to them by id |
| `tasks` | Tasks and subtasks (`parentId`), with priority, due and start dates, recurrence (`rule`, `fromCompletion`), reminders, labels, and completion |
| `filters` | Saved filters with their query and view options |
| `views` | Display options per list (`today`, `project:<id>`, `label:<id>`, `filter:<id>`) |
| `settings` | App settings held in a full workspace snapshot, including global task defaults |
| `attachments` | Files attached to tasks (`taskId`, `name`, `mimeType`, `size`, `sha256`); the bytes are the `attachments/<id>.<ext>` files of the manifest |
| `timeEntries` | Time spent on tasks (`taskId`, `startedAt`, `endedAt`, `pausedAt`, `pausedMs`, `note`); a running timer has `endedAt: null` and keeps running after a restore |

Rules:

- Pretty printed with two spaces; keys are sorted alphabetically inside each object, so two backups of the same data are byte for byte the same.
- Collection names in `data.json`, `counts` and the import report are camelCase (`timeEntries`). A backup without `attachments` has none.
- Every field named `...At` (`createdAt`, `updatedAt`, `completedAt`, `startedAt`, `endedAt`, `pausedAt`) is an ISO 8601 timestamp in UTC (`2026-12-04T09:30:00.123Z`); in memory these are milliseconds. Due and start dates stay as the domain writes them: `{ "date": "2026-12-05", "time": "09:00:00" }`, floating, without a time zone.
- The format also preserves extra collections such as the app’s `settings`. It exports, counts and imports those rows by ID. Each row must be an object with a string `id`. A numeric `updatedAt` takes part in merging.
- Adding a collection to the Rust side is one line in the `collections!` list in `packages/backup/src/data.rs` (plus a `Record` implementation for a new row type).

Portable backups leave out device-only sync accounts, credentials, the outbox and per-record sync metadata. They also remove each project’s local account assignment. Attachment files are included when requested and available on this device. Image links in task notes remain part of the note text. Export does not fetch their targets or rewrite their URLs.

## Encryption

An encrypted backup is a standard [age](https://age-encryption.org/v1) file that holds the whole ZIP, data and attachments alike. It uses age's passphrase recipient: scrypt derives the key from the password, and the payload is encrypted with ChaCha20-Poly1305 in 64 KiB chunks. The [`age`](https://crates.io/crates/age) crate (0.13) does the work; it builds for `wasm32-unknown-unknown` with its `web-sys` feature, and randomness comes from `getrandom` with its `wasm_js` backend there. Because the file is plain age, `age -d` or `rage -d` on a computer opens it too.

| Setting | Value |
| --- | --- |
| Detection | The file starts with `age-encryption.org/v1` |
| scrypt work factor when writing | `N = 2^18` (256 MiB, about 0.9 s in WebAssembly on a laptop); fixed, not measured, so a backup made on a fast desktop also opens on a phone |
| Largest work factor accepted when reading | `N = 2^20`, so a hostile file cannot make the app work for hours |
| Wrong password | "The password is wrong, or the backup is damaged." Nothing changes |
| No password given | "This backup is encrypted. Enter its password to open it." |

There is no way to recover a lost password; the export screen says so next to the password fields.

## Import

Import has two steps, and only the second changes anything.

1. `open(bytes, password)` decrypts when needed and checks the backup: the `format` marker, the format version (a newer version is refused with "Update Taskies to import it"), that `manifest.json`, `data.json` and every listed attachment are present, their sizes and SHA-256 checksums, the ISO timestamps, and the JSON shape of every row.
2. `plan(backup, current, options)` returns one change (rows to put and ids to delete per collection) and a report. The app stores the change in one transaction (`Workspace.importBackup`, one IndexedDB transaction on the web), so an import is all or nothing, and it is undoable as one step.

Modes:

| Mode | What happens |
| --- | --- |
| Merge | Rows are matched by id. A row only in the backup is added. A row in both takes the backup's version only when its `updatedAt` is newer; otherwise the current row stays (skipped). Rows without `updatedAt` (view settings) keep the current version. Nothing is deleted |
| Replace | The backup's rows replace everything; current rows that the backup lacks are deleted. The UI asks to type `REPLACE` first |

The report counts, per collection, rows added, updated, skipped, and removed, and lists every repair. Repairs make a backup consistent instead of refusing it (a backup of selected projects points at rows it does not hold, and a hand-edited file can be wrong):

| Found | Fixed as |
| --- | --- |
| Two rows with the same id | The first is kept |
| A task or section in a missing project | Moved to the Inbox |
| A task in a missing section, or in a section of another project | Taken out of the section |
| A subtask whose parent is missing, or a parent cycle | Becomes a task of its own |
| An attachment whose task is missing | Left out of the import |
| A subtask in another project or section than its parent | Moved to its parent's place |
| A project whose parent is missing, or a parent cycle | Becomes a top-level project |
| A label id that no label has | Removed from the task |
| A priority outside 1 to 4 | No priority (4) |
| A repeat rule that does not parse, or a repeating task without a due date | The task stops repeating |
| No Inbox after a replace | The current Inbox is kept, or a new one is made; extra Inbox projects become ordinary projects |
| Merging a backup whose Inbox has another id | Its tasks and sections go to the current Inbox |

The app imports into this device’s workspace. An existing project keeps its current account, and a new project starts locally. An account ID from the backup does not choose a server. Changes to projects already in an account follow the normal sync and sharing rules.

**Import as Separate List** copies one list, its sections and its tasks into the selected Taskies account. It starts private, with new IDs. Taskies stores the original identities in the encrypted data so it can identify a matching list after someone joins it. Attachments, labels, reminders, links, tracked time and personal settings remain in the backup and can be restored using the full import.

## Selected Projects

"Selected projects" exports those projects with their sub-projects, their sections and tasks, the time entries and attachments (records and files) of those tasks, the labels those tasks use, and the view settings of those projects and labels. Saved filters and unknown collections are left out, and `manifest.projects` lists the chosen ids. Imported into another device, references to projects outside the backup are repaired as above.

## Versions

`FORMAT_VERSION` in `packages/backup/src/json.rs` is the version this code writes, and the only one it reads: until 1.0.0 there are no upgrade steps for older formats (issue #80), so a format change bumps the version and older backups are refused. `packages/backup/tests/fixtures/backup-v1.zip` is a checked-in backup of the current version, read by the test `the_fixture_imports`; a format change rewrites it with the ignored test `write_fixture`.

## Size

The format adds ZIP, deflate, SHA-256 and age to the WebAssembly build. To keep app startup as it was, it is a separate module, `taskies_backup_wasm` (crate `taskies-backup-wasm` in `packages/wasm/backup`), which the settings page loads on first use (`loadBackupModule` in `apps/web/src/components/Backup/backup.ts`). The domain module does not depend on it (`pnpm boundaries`).

| Module | Release size | Gzip |
| --- | --- | --- |
| `taskies_wasm` (domain), before and after | 1,068 KB | 279 KB |
| `taskies_backup_wasm` (loaded on demand) | 2,024 KB | 565 KB |

## Memory and Large Backups

The reader accepts at most 1,408 MiB of input. The uncompressed limits are 64 MiB each for `manifest.json` and `data.json`, 10,000 attachments, 26 MiB per attachment including encryption overhead, and 1,280 MiB for data and attachment files combined. This allows for the default 1,024 MiB server attachment quota plus records and encryption. The manifest cannot raise these limits. The writer checks the same uncompressed limits. An oversized backup, including one created by an earlier version, fails before import or restore changes any records. The original file remains available.

Today the whole archive is built and read in memory, attachment files included (up to 25 MiB each), and WebAssembly gets the file as one byte array. Encrypted archives are held twice for a moment (ZIP and age). For devices with many large attachments, the next steps are:

- Export: write the ZIP to a `std::io::Write` sink instead of a `Vec` (the `zip` and `age` writers already stream), and on the web pass a sink that forwards chunks to a `WritableStream` (File System Access API, or a service worker download); attachments are read one at a time from the store.
- Import: read through `std::io::Read + Seek` from a `Blob` with ranged reads instead of one array, check each attachment's checksum while streaming it into the store, and keep only `data.json` in memory.
- Run export and import in a Web Worker so encryption and compression do not block the page; the import transaction then writes attachments in batches before the one data write.

## App Backups

Every app (web, desktop, Android) can write backup files on a schedule (issue #54), for every account kind (this device, Taskies, CalDAV), because it backs up the device's own store. The code is `AppBackups` in `apps/web/src/backups/app.ts`, and the "Automatic backups" group on the Backup settings page. Changes to backup settings propagate to other open tabs. Browsers and desktop web views with Web Locks coordinate backup runs so only one window writes a scheduled slot.

| Setting | Values |
| --- | --- |
| Schedule | Off, daily, or weekly (a weekday), at a time of day in the device's time zone |
| Backups to keep | 1 to 50 of this device’s archives. Rotation keeps a larger older archive if any of the newest retained copies is less than half its size |
| Include attachment files | On by default; files a Taskies account never downloaded to this device are left out |
| Backup folder | Desktop apps and Chromium browsers: a folder the person picks, with "Use default" to go back. Elsewhere the app's own storage |
| Encrypt New Backups | A generated password, kept in the device's secret store and shown when first created and on request. Changing the switch affects future backups. Existing archives and their saved password stay available |

- The app looks for a due backup when it starts and every minute while it runs (the desktop app keeps running in the tray). A backup missed while the app was closed runs once at the next chance. Automatic backups pause when the app falls back to temporary storage, and a workspace with no user data cannot replace its own existing archives. A failure is kept for the settings page ("Last backup failed at ...") and logged as `web.backups.write.failed`.
- New files are named `taskies-backup-<ms>-<device-id>.zip` or `.zip.age`; foreground writes add a unique suffix after the device ID. Automatic rotation uses only nonempty files with this device’s ID. Backups without a device identifier and backups from other devices remain available for download and restore. Each listed backup can be downloaded. Where they live (`Shelf` in `apps/web/src/backups/shelf.ts`):
  - Desktop apps (`DesktopShelf`, `packages/native/src/backups/files.rs`, picker in `apps/dca/src/backups.rs`): `backups/` in the app's data folder, or a folder picked in the system dialog. The app keeps the folder (file `backup-folder` in its data folder); the web view names only files. Writes go to a new temporary file that is flushed and renamed. On Unix, backup files are created with owner-only read and write permissions.
  - Android (`NativeShelf`): `backups/` in the app's data folder, which clearing the app's data deletes.
  - Chromium browsers (`BrowserShelf`, `apps/web/src/backups/browser.ts`): the origin private file system (OPFS), or a folder picked through the File System Access API. The browser keeps the folder's handle in IndexedDB (`taskies-backup-folder`) and may ask again for access after a restart; a scheduled backup cannot ask, so it fails with "Choose it again" until the person picks the folder again.
  - Other browsers: OPFS, folder `backups/`. Clearing the app's data deletes them.
- Android also runs due backups while the app is closed: the app saves its settings and status to `app-backups.json` in its data folder, and `BackupWorker.kt` (WorkManager, about every hour, when battery and storage are not low, skipped while the app is on screen) calls the Rust run in `packages/native/src/backups/run.rs` through JNI (`apps/apk/src/background.rs`). It writes the backup with the same format code (`taskies-backup`) from the SQLite store, prunes past the count, and records the outcome; the app takes the later outcome when it opens and plans the next slot in local time again. Android decides the exact time, so a backup can come later than its slot. Until the app opens again, a slot moves by whole days, so daylight saving can shift it by an hour.
- A restore is the import above in replace mode, as one step the app can undo; synced accounts then push the change like any other. If a retained archive needs a different password, enter that archive's password in the restore dialog.

## Server Backups

A Taskies server can keep backups of each account (issue #54), on a schedule and by hand. The code is `BackupService` in `taskies-core` (`packages/core/src/domains/backups`), the tables `backup_settings` and `backups`, the routes under `/api/v1/backups`, and the "Server backups" group of a Taskies account in the app's settings. The operator turns them on with a key ([env.md](./env.md#backups)).

| Setting | Values |
| --- | --- |
| Schedule | Off, daily, or weekly (a weekday), at a time of day in the account's time zone (the device's, when the schedule is set) |
| Backups to keep | 1 to `BACKUP_KEEP_MAX`; the oldest are deleted first, past the count or past `BACKUP_STORAGE_MB`, and the newest never |
| Back up now | `POST /api/v1/backups`, at most once per `BACKUP_NOW_MINUTES` |

Within one API process, only one backup, restore, cleanup or retention change runs per account at a time. Overlapping requests return `429 BACKUP_RATE_LIMITED`. A busy account stays due for the next scheduled check. Manual backups and restores have separate cooldowns of `BACKUP_NOW_MINUTES` each. A restore can be undone immediately once by restoring its undo copy. Deployments with multiple API processes need to route an account’s backup work to one process for this guarantee.

All accounts of one API process share one turn for backups and restores, because each holds the whole account in memory. While the turn is taken, another account gets `429 BACKUP_RATE_LIMITED` and comes next when it asks again within two minutes. Several waiting accounts get their turn in order. A scheduled backup stays due and asks every minute.

Plan memory for one job. In the container image a backup needs about twice the size of the account's files, and a restore about three times, because it also makes the undo copy. Records add up to 0.5 GiB. With the default `ATTACHMENTS_QUOTA_MB` the restore of a full account needs about 3.5 GiB. The server built for glibc returns freed memory later and needs about half more. Lower the quota on a smaller host.

An account with more records or files than [an archive can hold](#memory-and-large-backups) gets `422 BACKUP_TOO_LARGE` for a backup and for a restore, before they fill the memory. The settings page shows the reason when a scheduled backup stops for it.

Server backups capture each account's sealed records and files without opening them. They share the archive format and size checks with the app backups described above.

- The server reads the account's live records in one statement. It stores each encrypted envelope in the `sealed` collection with its record kind, ID and timestamp. Encrypted attachment bytes use the storage file name, `attachments/<sha256 of the id>.bin`.
- The server encrypts the archive to the operator's configured age key. The account vault still controls who can open the account's stored records.
- The server lists each backup with its time, size, counts, vault key ID and trigger (`manual`, `scheduled`, `restore`).

Scheduled runs: the `server` binary checks every minute for accounts whose `next_at` has passed, takes their backups (at most 20 a minute), and plans the next slot after now, so a server that was down runs each account once, not once per missed slot. A failure keeps its time and reason for the settings page ("Last backup failed at ..."), is logged as `api.backups.scheduled-failed`, and is retried at the next slot.

Restore (`GET /api/v1/backups/{id}/preview`, then `POST /api/v1/backups/{id}/restore` with `{ "confirm": true }`):

1. The server opens the file first, so a damaged backup fails before anything changes.
2. It backs up the current state (`restore`), so a restore can be undone by restoring that backup.
3. It writes missing attachment files and starts a sync transaction. The transaction compares the live record sequence numbers with those in the undo snapshot. If sync changed the account in the meantime, the restore stops with `422 BACKUP_ACCOUNT_CHANGED`. The caller can retry.
4. The transaction writes each changed record with a new `seq` and the restore time as `updatedAt`. It deletes live records missing from the backup. Devices sync to that state without a reset. Offline devices lose older changes under the usual conflict rule.
5. Only after commit does retention run. It protects the source and the undo copy even if that temporarily exceeds the count or storage limit. The next ordinary backup or settings change applies normal retention.

Once started, a restore continues if the client disconnects. If preparation fails, the server removes the provisional undo copy and keeps every earlier backup. If the database cannot confirm commit, both copies remain available for recovery. The preview compares counts and warns when the encryption key changed (`keyChanged`).

A restore never touches the vault. Records of a key that was replaced since open through the vault's retired keys. The restoring device reads the whole account again and writes those records with the current account key. It also writes restored records from lists it owns with each list’s current key. Other devices with a newer record or list key can apply the restored content after that rewrite. Attachment files that still exist are kept as they are (a file never changes under one attachment id). Server backups cover the Taskies server's data only: CalDAV accounts keep their data on the CalDAV server and rely on app backups and that server's own backups; operator database backups (`pg_dump`) stay the operator's job.

After restoring a full PostgreSQL database, keep all Taskies instances and jobs stopped. Run the server binary against the restored database with the database credentials used for migration.

```bash
server after-restore
```

In the container image, pass `after-restore` in the same position as [`migrate`](./deployment-container.md). Wait for the command to succeed before you restart Taskies. RSAuth ends restored sessions, access tokens, enrollment links, and unfinished sign-ins in one transaction. It also renews the sharing history so devices read their groups again after sign-in. Review restored accounts and permissions before reopening the service. Recreate any personal access tokens and other lasting program credentials that the restore ended.

## API

| Rust (`taskies_backup`) | WebAssembly (`@taskies/wasm/backup`) | Does |
| --- | --- | --- |
| `export(data, attachments, options)` | `exportBackup(data, options, files)` | Writes the ZIP, or the age file when `options.password` is set; the web app passes the files of the attachments on the device (`attachmentFiles`) and says how many were not |
| `file_name(date, encrypted)` | `backupFileName(today, encrypted)` | `taskies-backup-YYYY-MM-DD.zip` or `.zip.age` |
| `is_encrypted(bytes)` | `isEncryptedBackup(bytes)` | True for an age file |
| `open(bytes, password)` | `openBackup(bytes, password?)` | Decrypts and checks; returns manifest, data, and attachment files (`Uint8Array`s); `Workspace.importBackup` stores the files of the attachments it imports before the data |
| `plan(backup, current, options)` | `planImport(backup, current, options)` | One change and a report; changes nothing |
| `select(data, projects)` | (through `options.projects`) | The part of the data that belongs to some projects |
