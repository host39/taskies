// The storage port of the web UI. The browser uses IndexedDB; the Tauri apps will use SQLite
// behind the same interface, and sync backends work against whichever store is local.

import type {
  Account,
  Attachment,
  Due,
  Label,
  Project,
  QuietHours,
  Reminder,
  SavedFilter,
  Section,
  Snooze,
  Task,
  TaskDefaults,
  TimeEntry,
  ViewOptions,
} from "@taskies/wasm";

import type { Envelope } from "@taskies/wasm/crypto";

/** Display options of one list (`today`, `project:<id>`, `label:<id>`, `filter:<id>`). */
export type ViewSetting = { id: string; order: number; options: ViewOptions };

/** The id of the one settings row. */
export const SETTINGS = "settings";

/** The Inbox belongs to this device. Remote project records cannot replace it. */
export const INBOX = "inbox";

export function isRemoteInbox(
  kind: Kind,
  id: string,
  data?: Record<string, unknown> | null
): boolean {
  return kind === "projects" && (id === INBOX || data?.inbox === true);
}

/**
 * App settings: one row, id `settings`. `defaults` are the global task defaults (#8); absent
 * fields mean the app's own. Per-project defaults live on each project. `parallelTimers` lets
 * several time tracking timers run at once (#17); absent means one at a time.
 */
export type Settings = {
  id: string;
  order: number;
  defaults: TaskDefaults;
  parallelTimers?: boolean;
  /**
   * When reminders of all-day tasks ring, and when "when overdue" rings each day (`HH:MM:SS`,
   * #7); absent means 09:00.
   */
  reminderTime?: string;
  /** Local clock times during which reminders are postponed. */
  quietHours?: QuietHours;
  /** Optional local wall-clock time for the daily summary. */
  dailySummaryTime?: string;
  /**
   * The Taskies account that labels, saved filters, view options and settings follow
   * (`docs/sync.md`); absent keeps them local. Device-only: never pushed, kept on pulls.
   */
  homeAccount?: string;
  /** The account new projects go to; absent makes them local. Device-only like `homeAccount`. */
  defaultAccount?: string;
};

/** Everything the UI holds in memory, one list per kind. */
export type Snapshot = {
  projects: Project[];
  sections: Section[];
  labels: Label[];
  tasks: Task[];
  filters: SavedFilter[];
  views: ViewSetting[];
  settings: Settings[];
  timeEntries: TimeEntry[];
  attachments: Attachment[];
};

export type Kind = keyof Snapshot;

export const KINDS: Kind[] = [
  "projects",
  "sections",
  "labels",
  "tasks",
  "filters",
  "views",
  "settings",
  "timeEntries",
  "attachments",
];

/** What a change does to one kind: rows to store (insert or replace) and ids to delete. */
export type Rows<T> = { put?: T[]; delete?: string[] };

/** One atomic write: either every part is stored, or none is. */
export type Change = { [K in Kind]?: Rows<Snapshot[K][number]> };

export class StaleRecordWrite extends Error {
  constructor() {
    super("A record changed in another tab. Copy any unsaved text, then reload before retrying.");
  }
}

/** A sync credential (Taskies session token, CalDAV password), keyed by account id. */
export type Secret = { id: string; secret: string };

/**
 * A local change waiting for an account (`docs/sync.md`, "Client Engine"). `id` is
 * `account|kind|record`; `version` grows on every write, so a run clears only the entries it
 * pushed and keeps the ones changed again meanwhile.
 */
export type OutboxEntry = {
  id: string;
  account: string;
  kind: Kind;
  record: string;
  version: number;
  /** When it was written: a deletion has no record left to carry its time (conflicts). */
  at: number;
  /** Choosing a Home Account can initialize a missing record, never overwrite one. */
  initializeHome?: boolean;
  /** The joined list before the first pending edit, even after moving or deleting the row. */
  sourceList?: string;
  /** CalDAV triggers touched since the last acknowledged write. Never inferred from a title edit. */
  reminderEdits?: Reminder[];
  /** The record a deletion took away: it comes back when a later edit elsewhere wins. */
  was?: { id: string };
};

/** The desktop reminder queue's device-only metadata key. Account metadata keys include `|`. */
export const DESKTOP_SNOOZES = "device-reminder-snoozes";
export const DAILY_SUMMARY = "device-daily-summary";
export const STORE_REVISION = "device-store-revision";
export const NEW_OUTBOX_VERSION = -1;
const SYNC_CHECKPOINT = "|device-run";

export function checkpointId(account: string): string {
  return `${account}${SYNC_CHECKPOINT}`;
}

export function hideCheckpoints(device: Device): Device {
  device.meta = device.meta.filter(({ id }) => id.slice(id.indexOf("|")) !== SYNC_CHECKPOINT);
  return device;
}

export type StoredSnooze = Snooze & {
  /** The exact device instant when a snooze was resolved in the local time zone. */
  deadline?: number;
  occurrence: Due | null;
};

/** A record's last server sequence, or local metadata stored alongside the sync state. */
export type SyncMeta = {
  id: string;
  seq: number;
  /** The last sealed Taskies attachment record, retained through a tombstone for Undo. */
  attachmentRecord?: Envelope;
  move?: ProjectMove;
  desktopSnoozes?: StoredSnooze[];
  summaryDay?: string;
};

/** A device-local transfer. Neither the old IDs nor the account IDs leave the device. */
export type ProjectMove = {
  source: string;
  destination: string;
  rows: {
    kind: "projects" | "sections" | "tasks" | "timeEntries" | "attachments";
    original: string;
    copy: string;
    base?: number;
    expected?: { id: string };
  }[];
};

/** Data that never leaves the device: not synced, not in backups. */
export type Device = {
  accounts: Account[];
  secrets: Secret[];
  outbox: OutboxEntry[];
  meta: SyncMeta[];
};

/** The OS credential store could not be opened. Keep non-secret rows for offline work. */
export class CredentialsLocked extends Error {
  constructor(
    readonly device: Device,
    message = "Unlock the secret store on this device and reopen Taskies. Your changes stay on this device until sync resumes."
  ) {
    super(message);
  }
}

/** Only readers that do not need credentials can use this partial view. */
export async function deviceSnapshot(store: Store) {
  try {
    return { device: await store.loadDevice(), locked: undefined };
  } catch (error) {
    if (!(error instanceof CredentialsLocked)) throw error;
    return { device: error.device, locked: error };
  }
}

export type DeviceKind = keyof Device;

export const DEVICE_KINDS: DeviceKind[] = ["accounts", "secrets", "outbox", "meta"];

export type DeviceChange = { [K in DeviceKind]?: Rows<Device[K][number]> };

/** The outbox and meta key of a record in an account. */
export function syncKey(account: string, kind: Kind, record: string): string {
  return `${account}|${kind}|${record}`;
}

export function emptyDevice(): Device {
  return { accounts: [], secrets: [], outbox: [], meta: [] };
}

/** Attachment bytes stay on the device while an open workspace may undo a deletion. */
export type BlobRow = { id: string; bytes: Blob };

/** The sync meta key that says an account's server has an attachment's file. */
export function blobKey(account: string, id: string): string {
  return `${account}|blobs|${id}`;
}

export type QueueSnapshot = {
  outbox: OutboxEntry[];
  revision: number;
};

export type SyncDeviceSnapshot = {
  device: Device;
  revision: number;
  credentialsLocked?: string;
};

export type SyncSnapshot = SyncDeviceSnapshot & { snapshot: Snapshot };

export function withoutStoreRevision(device: Device): number {
  const index = device.meta.findIndex(({ id }) => id === STORE_REVISION);
  if (index < 0) return 0;
  const [row] = device.meta.splice(index, 1);
  return row?.seq ?? 0;
}

export function stampEntries(device: DeviceChange | undefined, revision: number | undefined): void {
  if (revision === undefined) return;
  for (const row of device?.outbox?.put ?? []) {
    if (row.version === NEW_OUTBOX_VERSION) row.version = revision;
  }
}

export interface Store {
  /** Reads everything. Called once at startup. */
  load(): Promise<Snapshot>;
  /** Reads the device-only data (accounts, secrets, outbox, sync meta). */
  loadDevice(): Promise<Device>;
  /** Reads the record payloads and their sync inputs from one committed snapshot. */
  readSync(): Promise<SyncSnapshot>;
  /** Reads the committed device and outbox state without reading workspace rows. */
  readSyncDevice(): Promise<SyncDeviceSnapshot>;
  /** Reads the queued rows without opening the credential store. */
  readQueue(): Promise<QueueSnapshot>;
  /**
   * Applies records, their device data (including the outbox), and new files in one transaction.
   * Rejects, changing nothing, if any part fails.
   * With expectations, compare old rows (put) and previously absent IDs (delete) in the same
   * transaction. Reject the entire write if they no longer match.
   * A write with an expected revision returns null if another transaction has changed the store.
   */
  write(
    change: Change,
    device?: DeviceChange,
    expected?: Change,
    blobs?: BlobRow[],
    expectedRevision?: number
  ): Promise<number | null | undefined>;
  /** Stores the secret only if its ID is unused, and reports whether it was created. */
  createSecret(row: Secret): Promise<boolean>;
  /** An attachment's bytes, or `undefined` when they are not on this device. */
  getBlob(id: string): Promise<Blob | undefined>;
  putBlob(row: BlobRow, expectedChecksum?: string): Promise<boolean>;
  deleteBlobs(ids: string[]): Promise<void>;
  /** The ids of every stored blob, without reading the bytes. */
  blobIds(): Promise<string[]>;
  /** Releases the connection (tests and shutdown). */
  close(): void;
}

export function emptySnapshot(): Snapshot {
  return {
    projects: [],
    sections: [],
    labels: [],
    tasks: [],
    filters: [],
    views: [],
    settings: [],
    timeEntries: [],
    attachments: [],
  };
}

export function isEmpty(change: Change): boolean {
  return KINDS.every((kind) => !change[kind]?.put?.length && !change[kind]?.delete?.length);
}

/** Adds `rows` to `target`; a later put or delete wins over an earlier one for the same id. */
function mergeRows(target: Rows<{ id: string }>, rows: Rows<{ id: string }>): void {
  for (const id of rows.delete ?? []) {
    target.put = target.put?.filter((row) => row.id !== id);
    target.delete = [...(target.delete ?? []).filter((other) => other !== id), id];
  }
  for (const row of rows.put ?? []) {
    target.delete = target.delete?.filter((id) => id !== row.id);
    target.put = [...(target.put ?? []).filter((other) => other.id !== row.id), row];
  }
}

/** Combines changes into one; later puts and deletes win over earlier ones for the same id. */
export function combine(...changes: Change[]): Change {
  const result: Change = {};
  for (const change of changes) {
    for (const kind of KINDS) {
      const rows = change[kind] as Rows<{ id: string }> | undefined;
      if (!rows) continue;
      const target = (result[kind] ?? {}) as Rows<{ id: string }>;
      (result[kind] as Rows<{ id: string }>) = target;
      mergeRows(target, rows);
    }
  }
  return result;
}
