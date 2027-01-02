import type { Attachment, ListData, Task, TimeEntry } from "@taskies/wasm";
import { type Change, KINDS, type Rows, type Snapshot } from "@web/store/types";
import type { State } from "@web/workspace/workspace";

type Row = { id: string; order: number };

export function filesAndTimeFor(snapshot: Snapshot, tasks: Task[]) {
  const ids = new Set(tasks.map((task) => task.id));
  return {
    timeEntries: { put: snapshot.timeEntries.filter((entry) => ids.has(entry.taskId)) },
    attachments: { put: snapshot.attachments.filter((file) => ids.has(file.taskId)) },
  };
}

/** The stored part of the state: every collection, without undo and error. */
export function pick(state: State): Snapshot {
  return {
    projects: state.projects,
    sections: state.sections,
    labels: state.labels,
    tasks: state.tasks,
    filters: state.filters,
    views: state.views,
    settings: state.settings,
    timeEntries: state.timeEntries,
    attachments: state.attachments,
  };
}

/** Reads the project and the rows that belong to that list. */
export function listData(
  data: Pick<Snapshot, "projects" | "sections" | "tasks">,
  id: string
): ListData | undefined {
  const project = data.projects.find((item) => item.id === id);
  if (!project || project.inbox) return;
  return {
    project,
    sections: data.sections.filter((row) => row.projectId === id),
    tasks: data.tasks.filter((row) => row.projectId === id),
  };
}

export function matchesList(state: State, expected: ListData): boolean {
  const live = listData(state, expected.project.id);
  return (
    live?.project === expected.project &&
    live.sections.length === expected.sections.length &&
    live.sections.every((row, i) => row === expected.sections[i]) &&
    live.tasks.length === expected.tasks.length &&
    live.tasks.every((row, i) => row === expected.tasks[i])
  );
}

/** The change that takes `change` back, given the state before it. */
export function inverse(state: Snapshot, change: Change): Change {
  const result: Change = {};
  for (const kind of KINDS) {
    const rows = change[kind] as Rows<Row> | undefined;
    if (!rows) continue;
    const current = new Map((state[kind] as Row[]).map((row) => [row.id, row]));
    const put: Row[] = [];
    const remove: string[] = [];
    const touched = new Set([...(rows.put ?? []).map((row) => row.id), ...(rows.delete ?? [])]);
    for (const id of touched) {
      const before = current.get(id);
      if (before) put.push(before);
      else remove.push(id);
    }
    (result[kind] as Rows<Row>) = { put, delete: remove };
  }
  return result;
}

export function rollback(current: Snapshot, before: Snapshot, failed: Change): Snapshot {
  const undo = inverse(before, failed);
  for (const kind of KINDS) {
    const rows = undo[kind] as Rows<Row> | undefined;
    if (!rows) continue;
    const live = new Map((current[kind] as Row[]).map((row) => [row.id, row]));
    const optimistic = new Map(failed[kind]?.put?.map((row) => [row.id, row]));
    const stillOptimistic = (id: string) => live.get(id) === optimistic.get(id);
    rows.put = rows.put?.filter((row) => stillOptimistic(row.id));
    rows.delete = rows.delete?.filter(stillOptimistic);
  }
  return apply(current, undo);
}

/** Applies a change to in-memory lists, keeping them sorted by `order`. */
export function apply(state: Snapshot, change: Change): Snapshot {
  const next = pick({ ...state, undo: null, error: null });
  for (const kind of KINDS) {
    const rows = change[kind] as Rows<Row> | undefined;
    (next[kind] as Row[]) = merge(state[kind] as Row[], rows?.put, rows?.delete);
  }
  return next;
}

function merge<T extends Row | TimeEntry | Attachment>(
  items: T[],
  put?: T[],
  remove?: string[]
): T[] {
  if (!put?.length && !remove?.length) {
    return items;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const id of remove ?? []) {
    byId.delete(id);
  }
  for (const item of put ?? []) {
    byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => position(a) - position(b));
}

/**
 * Where a row sorts: by `order`, a time entry (which has none) by its start, an attachment by
 * when it was added.
 */
function position(row: Row | TimeEntry | Attachment): number {
  if ("startedAt" in row) return row.startedAt;
  if ("sha256" in row) return row.createdAt;
  return row.order;
}
