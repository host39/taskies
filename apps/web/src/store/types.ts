// The storage port of the web UI. The browser uses IndexedDB; the Tauri apps will use SQLite
// behind the same interface, and sync backends work against whichever store is local.

import type {
  Label,
  Project,
  SavedFilter,
  Section,
  Task,
  TaskDefaults,
  TimeEntry,
  ViewOptions,
} from "@taskies/wasm";

/** Display options of one list (`today`, `project:<id>`, `label:<id>`, `filter:<id>`). */
export type ViewSetting = { id: string; order: number; options: ViewOptions };

/** The id of the one settings row. */
export const SETTINGS = "settings";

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
];

/** What a change does to one kind: rows to store (insert or replace) and ids to delete. */
export type Rows<T> = { put?: T[]; delete?: string[] };

/** One atomic write: either every part is stored, or none is. */
export type Change = { [K in Kind]?: Rows<Snapshot[K][number]> };

export interface Store {
  /** Reads everything. Called once at startup. */
  load(): Promise<Snapshot>;
  /** Applies a change in one transaction. Rejects, changing nothing, if any part fails. */
  write(change: Change): Promise<void>;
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
