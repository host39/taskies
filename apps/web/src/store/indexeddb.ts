// IndexedDB store for local-only mode on the web (#10).
//
// Schema changes add a step to `MIGRATIONS`; never edit a released step. Each step runs inside
// the upgrade transaction, so a failed upgrade leaves the previous version in place.

import type {
  Account,
  Attachment,
  Label,
  Project,
  SavedFilter,
  Section,
  Task,
  TimeEntry,
} from "@taskies/wasm";
import {
  type BlobRow,
  type Change,
  DEVICE_KINDS,
  type Device,
  type DeviceChange,
  emptyDevice,
  emptySnapshot,
  KINDS,
  type OutboxEntry,
  type Rows,
  type Secret,
  type Settings,
  type Snapshot,
  type Store,
  type SyncMeta,
  type ViewSetting,
} from "@web/store/types";
import { type DBSchema, type IDBPDatabase, type IDBPTransaction, openDB } from "idb";

export const DATABASE = "taskies";

interface Schema extends DBSchema {
  projects: { key: string; value: Project; indexes: { order: number } };
  sections: { key: string; value: Section; indexes: { projectId: string } };
  labels: { key: string; value: Label; indexes: { name: string } };
  filters: { key: string; value: SavedFilter; indexes: { order: number } };
  views: { key: string; value: ViewSetting };
  settings: { key: string; value: Settings };
  timeEntries: { key: string; value: TimeEntry; indexes: { taskId: string; startedAt: number } };
  tasks: {
    key: string;
    value: Task;
    indexes: { projectId: string; dueDate: string; completedAt: number; parentId: string };
  };
  accounts: { key: string; value: Account };
  secrets: { key: string; value: Secret };
  outbox: { key: string; value: OutboxEntry; indexes: { account: string } };
  meta: { key: string; value: SyncMeta };
  attachments: { key: string; value: Attachment; indexes: { taskId: string } };
  blobs: { key: string; value: BlobRow };
}

type Name = (typeof KINDS)[number] | (typeof DEVICE_KINDS)[number];

type Upgrade = IDBPTransaction<Schema, (Name | "blobs")[], "versionchange">;

const NAMES: Name[] = [...KINDS, ...DEVICE_KINDS];

/** Step `n` upgrades the database from version `n` to `n + 1`. */
const MIGRATIONS: ((database: IDBPDatabase<Schema>, transaction: Upgrade) => void)[] = [
  (database) => {
    const projects = database.createObjectStore("projects", { keyPath: "id" });
    projects.createIndex("order", "order");
    const tasks = database.createObjectStore("tasks", { keyPath: "id" });
    tasks.createIndex("projectId", "projectId");
    tasks.createIndex("dueDate", "due.date");
    tasks.createIndex("completedAt", "completedAt");
  },
  // Version 2: sections, labels, and subtasks.
  (database, transaction) => {
    database.createObjectStore("sections", { keyPath: "id" }).createIndex("projectId", "projectId");
    database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
    transaction.objectStore("tasks").createIndex("parentId", "parentId");
  },
  // Version 3: saved filters and per-view display options.
  (database) => {
    database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
    database.createObjectStore("views", { keyPath: "id" });
  },
  // Version 4: app settings (global task defaults). Project defaults ride on the project rows.
  (database) => {
    database.createObjectStore("settings", { keyPath: "id" });
  },
  // Version 5: time entries (#17). A running timer is an entry without `endedAt`.
  (database) => {
    const entries = database.createObjectStore("timeEntries", { keyPath: "id" });
    entries.createIndex("taskId", "taskId");
    entries.createIndex("startedAt", "startedAt");
  },
  // Version 6: sync (`docs/sync.md`). Accounts, their secrets, the outbox of local changes and
  // per-record sync state; all of them stay on the device.
  (database) => {
    database.createObjectStore("accounts", { keyPath: "id" });
    database.createObjectStore("secrets", { keyPath: "id" });
    database.createObjectStore("outbox", { keyPath: "id" }).createIndex("account", "account");
    database.createObjectStore("meta", { keyPath: "id" });
  },
  // Version 7: attachments (#5). Their records sync like other kinds; their bytes live in
  // `blobs`, keyed by attachment id, apart from the record kinds.
  (database) => {
    database.createObjectStore("attachments", { keyPath: "id" }).createIndex("taskId", "taskId");
    database.createObjectStore("blobs", { keyPath: "id" });
  },
];

export const VERSION = MIGRATIONS.length;

export class IndexedDbStore implements Store {
  private constructor(private readonly database: IDBPDatabase<Schema>) {}

  static async open(name = DATABASE): Promise<IndexedDbStore> {
    const database = await openDB<Schema>(name, VERSION, {
      upgrade(db, oldVersion, _newVersion, transaction) {
        for (const step of MIGRATIONS.slice(oldVersion)) {
          step(db, transaction);
        }
      },
    });
    return new IndexedDbStore(database);
  }

  async load(): Promise<Snapshot> {
    const transaction = this.database.transaction(KINDS, "readonly");
    const rows = await Promise.all(KINDS.map((kind) => transaction.objectStore(kind).getAll()));
    await transaction.done;
    const snapshot = emptySnapshot();
    KINDS.forEach((kind, index) => {
      (snapshot[kind] as unknown[]) = rows[index] ?? [];
    });
    return snapshot;
  }

  async loadDevice(): Promise<Device> {
    const transaction = this.database.transaction(DEVICE_KINDS, "readonly");
    const rows = await Promise.all(
      DEVICE_KINDS.map((kind) => transaction.objectStore(kind).getAll())
    );
    await transaction.done;
    const device = emptyDevice();
    DEVICE_KINDS.forEach((kind, index) => {
      (device[kind] as unknown[]) = rows[index] ?? [];
    });
    return device;
  }

  async write(change: Change, device: DeviceChange = {}): Promise<void> {
    const parts = { ...change, ...device } as Partial<Record<Name, Rows<{ id: string }>>>;
    const names = NAMES.filter((name) => parts[name]);
    if (!names.length) return;
    const transaction = this.database.transaction(names, "readwrite");
    // Every request and `done` reject when the transaction aborts; keep handlers on all of
    // them so an abort never surfaces as an unhandled rejection.
    const pending: Promise<unknown>[] = [];
    const track = (request: Promise<unknown>) => {
      request.catch(() => undefined);
      pending.push(request);
    };
    transaction.done.catch(() => undefined);
    try {
      // Requests are created inside the try: a bad key throws synchronously, and the
      // transaction must still be aborted so earlier puts in it are not committed.
      for (const name of names) {
        const store = transaction.objectStore(name);
        for (const id of parts[name]?.delete ?? []) track(store.delete(id));
        for (const row of parts[name]?.put ?? []) track(store.put(row as never));
      }
      await Promise.all(pending);
      await transaction.done;
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // The transaction already aborted on its own.
      }
      throw error;
    }
  }

  async getBlob(id: string): Promise<ArrayBuffer | undefined> {
    return (await this.database.get("blobs", id))?.bytes;
  }

  async putBlob(row: BlobRow): Promise<void> {
    await this.database.put("blobs", row);
  }

  async deleteBlobs(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const transaction = this.database.transaction("blobs", "readwrite");
    await Promise.all([...ids.map((id) => transaction.store.delete(id)), transaction.done]);
  }

  async blobIds(): Promise<string[]> {
    return this.database.getAllKeys("blobs");
  }

  close(): void {
    this.database.close();
  }
}
