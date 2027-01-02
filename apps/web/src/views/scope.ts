// The filter bar above a list: one source, one project (with its sub-projects), one label, a lowest priority,
// and whether completed tasks show. The page's own list comes from the domain; the bar only
// narrows it.

import { type Project, subprojects, type Task } from "@taskies/wasm";
import { projectAccounts } from "@web/sync/outbox";

export type Scope = {
  completed: boolean;
  /** An account id, null for Local, or undefined for every source. */
  accountId?: string | null;
  /** A project id, or empty for every project. */
  projectId: string;
  /** A label id, or empty for every label. */
  labelId: string;
  /** 1 to 3, or 4 for every priority. */
  priority: number;
};

export const NO_SCOPE: Scope = { completed: false, projectId: "", labelId: "", priority: 4 };

export const PRIORITY_CHOICES: readonly { value: number; label: string }[] = [
  { value: 4, label: "Any" },
  { value: 1, label: "1" },
  { value: 2, label: "2 and Up" },
  { value: 3, label: "3 and Up" },
];

/** The task source follows its project's top-level owner. The Inbox stays Local. */
export function inSource(
  tasks: Task[],
  accountId: Scope["accountId"],
  projects: Project[]
): Task[] {
  if (accountId === undefined) return tasks;
  const owners = projectAccounts(projects);
  return tasks.filter(({ projectId }) => (owners.get(projectId) ?? null) === accountId);
}

/** The tasks the bar leaves, in their order; the same array when it filters nothing. */
export function inScope(
  tasks: Task[],
  scope: Omit<Scope, "completed">,
  projects: Project[]
): Task[] {
  const { projectId, labelId, priority } = scope;
  const sourced = inSource(tasks, scope.accountId, projects);
  if (!projectId && !labelId && priority === 4) return sourced;
  const wanted = projectId ? new Set([projectId, ...subprojects(projects, projectId)]) : null;
  return sourced.filter(
    (task) =>
      (!wanted || wanted.has(task.projectId)) &&
      (!labelId || task.labels.includes(labelId)) &&
      task.priority <= priority
  );
}
