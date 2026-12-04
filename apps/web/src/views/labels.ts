// Labels in the views: the tasks of a label page, open-task counts for the sidebar, and the
// label picker's search.

import type { Label, Task } from "@taskies/wasm";

/** The tasks with a label, across projects: open ones, then completed ones when asked. */
export function withLabel(tasks: Task[], labelId: string, completed = false): Task[] {
  const tagged = tasks.filter((task) => task.labels.includes(labelId));
  const open = tagged.filter((task) => task.completedAt === null);
  return completed ? [...open, ...tagged.filter((task) => task.completedAt !== null)] : open;
}

/** Open tasks per label id. */
export function labelCounts(tasks: Task[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.completedAt !== null) continue;
    for (const id of task.labels) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The labels whose names contain `query` (ignoring case), and whether the picker offers to
 * create a label named `query`: it does when no label has that exact name.
 */
export function searchLabels(labels: Label[], query: string): { found: Label[]; create: boolean } {
  const wanted = query.trim().toLowerCase();
  const found = wanted
    ? labels.filter((label) => label.name.toLowerCase().includes(wanted))
    : labels;
  const create = wanted !== "" && !labels.some((label) => label.name.toLowerCase() === wanted);
  return { found, create };
}

/** The labels with these ids, in the labels' own order; unknown ids are skipped. */
export function pickLabels(labels: Label[], ids: string[]): Label[] {
  const wanted = new Set(ids);
  return labels.filter((label) => wanted.has(label.id));
}
