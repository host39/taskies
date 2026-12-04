// The storage port of the web UI. The browser uses IndexedDB; the Tauri apps will use SQLite
// behind the same interface, and sync backends work against whichever store is local.

import type { Project, Task } from "@taskies/wasm";

/** Everything the UI holds in memory. */
export type Snapshot = {
  projects: Project[];
  tasks: Task[];
};

/** One atomic write: either every part is stored, or none is. */
export type Change = {
  putProjects?: Project[];
  deleteProjects?: string[];
  putTasks?: Task[];
  deleteTasks?: string[];
};

export interface Store {
  /** Reads everything. Called once at startup. */
  load(): Promise<Snapshot>;
  /** Applies a change in one transaction. Rejects, changing nothing, if any part fails. */
  write(change: Change): Promise<void>;
  /** Releases the connection (tests and shutdown). */
  close(): void;
}

export function isEmpty(change: Change): boolean {
  return (
    !change.putProjects?.length &&
    !change.deleteProjects?.length &&
    !change.putTasks?.length &&
    !change.deleteTasks?.length
  );
}
