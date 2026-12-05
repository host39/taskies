// Typed entry point to the backup format compiled to WebAssembly (`docs/backup.md`). It is a
// module of its own, separate from the domain in `index.ts`: ZIP, checksums and encryption are
// large, and only the backup screen needs them. Call `loadBackup()` before any other function;
// every function after that is synchronous.

import type { AttachmentEntry } from "#generated/AttachmentEntry";
import type { Change } from "#generated/Change";
import type { Data } from "#generated/Data";
import type { ExportOptions } from "#generated/ExportOptions";
import type { FileEntry } from "#generated/FileEntry";
import type { ImportOptions } from "#generated/ImportOptions";
import type { Manifest } from "#generated/Manifest";
import type { Mode } from "#generated/Mode";
import type { Plan } from "#generated/Plan";
import type { Report } from "#generated/Report";
import type { Rows } from "#generated/Rows";
import type { Tally } from "#generated/Tally";
import type { ViewSetting } from "#generated/ViewSetting";
import init, * as wasm from "#pkg/taskies_backup_wasm.js";

export type {
  AttachmentEntry,
  Change,
  Data,
  ExportOptions,
  FileEntry,
  ImportOptions,
  Manifest,
  Mode,
  Plan,
  Report,
  Rows,
  Tally,
  ViewSetting,
};

/** What `loadBackup` accepts: nothing in the browser, or the module's bytes in tests. */
export type BackupSource = Parameters<typeof init>[0];

/**
 * The data a backup holds: the known collections, plus any collection this version does not
 * know yet (rows with string ids), which is exported and imported as it is.
 */
export type BackupData = Data & { [collection: string]: unknown[] };

/** An attachment file in a backup: its record's id, name and MIME type, and its bytes. */
export type BackupFile = { id: string; name: string; mimeType: string; bytes: Uint8Array };

/** A backup that opened and passed every check, with its attachment files. */
export type OpenedBackup = { manifest: Manifest; data: BackupData; attachments: BackupFile[] };

let loading: Promise<unknown> | undefined;

export function loadBackup(source?: BackupSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

/** Drops keys whose value is `undefined`; the bindings treat a present `undefined` as a value. */
function defined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}

/**
 * Writes a backup archive: a ZIP, or an age encrypted ZIP when `options.password` is set. Each
 * file is stored as `attachments/<id>.<ext>`.
 */
export function exportBackup(
  data: BackupData,
  options: ExportOptions,
  files: BackupFile[] = []
): Uint8Array {
  const info = files.map(({ id, name, mimeType }) => ({ id, name, mimeType }));
  return wasm.exportBackup(
    data,
    defined(options),
    info,
    files.map((file) => file.bytes)
  );
}

/** `taskies-backup-YYYY-MM-DD.zip`, or `.zip.age` when encrypted; `today` is the local date. */
export function backupFileName(today: string, encrypted: boolean): string {
  return wasm.backupFileName(today, encrypted);
}

/** True when the file is an encrypted backup, which needs a password. */
export function isEncryptedBackup(bytes: Uint8Array): boolean {
  return wasm.isEncryptedBackup(bytes);
}

/**
 * Opens and checks a backup (format version, files, checksums, JSON shape), decrypting it with
 * `password` when it is encrypted. Throws a message for the user when the password is wrong or
 * missing, or the file is damaged. Changes nothing.
 */
export function openBackup(bytes: Uint8Array, password?: string): OpenedBackup {
  return wasm.openBackup(bytes, password || undefined);
}

/**
 * Plans importing a backup into the current data as one change, with counts and warnings.
 * Changes nothing: the caller stores `change` in one transaction.
 */
export function planImport(backup: BackupData, current: BackupData, options: ImportOptions): Plan {
  return wasm.planImport(backup, current, options);
}
