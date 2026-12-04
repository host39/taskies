// IndexedDB store for local-only mode on the web (#10).
//
// Schema changes add a step to `MIGRATIONS`; never edit a released step. Each step runs inside
// the upgrade transaction, so a failed upgrade leaves the previous version in place.

import type { Project, Task } from "@taskies/wasm";
import type { Change, Snapshot, Store } from "@web/store/types";
import { type DBSchema, type IDBPDatabase, type IDBPTransaction, openDB } from "idb";

export const DATABASE = "taskies";

interface Schema extends DBSchema {
  projects: { key: string; value: Project; indexes: { order: number } };
  tasks: {
    key: string;
    value: Task;
    indexes: { projectId: string; dueDate: string; completedAt: number };
  };
}

type Upgrade = IDBPTransaction<Schema, ("projects" | "tasks")[], "versionchange">;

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
    const transaction = this.database.transaction(["projects", "tasks"], "readonly");
    const [projects, tasks] = await Promise.all([
      transaction.objectStore("projects").getAll(),
      transaction.objectStore("tasks").getAll(),
    ]);
    await transaction.done;
    return { projects, tasks };
  }

  async write(change: Change): Promise<void> {
    const transaction = this.database.transaction(["projects", "tasks"], "readwrite");
    const projects = transaction.objectStore("projects");
    const tasks = transaction.objectStore("tasks");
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
      for (const project of change.putProjects ?? []) track(projects.put(project));
      for (const id of change.deleteProjects ?? []) track(projects.delete(id));
      for (const task of change.putTasks ?? []) track(tasks.put(task));
      for (const id of change.deleteTasks ?? []) track(tasks.delete(id));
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
