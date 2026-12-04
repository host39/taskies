// IndexedDB store for local-only mode on the web (#10).
//
// Schema changes add a step to `MIGRATIONS`; never edit a released step. Each step runs inside
// the upgrade transaction, so a failed upgrade leaves the previous version in place.

import type { Label, Project, SavedFilter, Section, Task, TimeEntry } from "@taskies/wasm";
import {
  type Change,
  emptySnapshot,
  KINDS,
  type Settings,
  type Snapshot,
  type Store,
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
}

type Upgrade = IDBPTransaction<Schema, (typeof KINDS)[number][], "versionchange">;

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

  async write(change: Change): Promise<void> {
    const transaction = this.database.transaction(KINDS, "readwrite");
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
      for (const kind of KINDS) {
        const store = transaction.objectStore(kind);
        for (const id of change[kind]?.delete ?? []) track(store.delete(id));
        for (const row of change[kind]?.put ?? []) track(store.put(row as never));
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

  close(): void {
    this.database.close();
  }
}
