// Where a task, section, or project lands when it is dragged, indented, or outdented. Positions
// come from the domain's `orderBetween`; moves are saved with `Workspace.moveTask`,
// `reorderSection`, and `updateProject`.

import { orderBetween, type Placement, type Project, type Task } from "@taskies/wasm";

type Ordered = { id: string; order: number };

function sorted<T extends Ordered>(items: T[]): T[] {
  return [...items].sort((a, b) => a.order - b.order);
}

/** The order that puts `id` right before (or after) `target` among `siblings`. */
export function orderNear(siblings: Ordered[], id: string, target: string, after: boolean): number {
  const list = sorted(siblings.filter((item) => item.id !== id));
  const at = list.findIndex((item) => item.id === target);
  if (at < 0) return orderLast(siblings, id);
  const before = after ? list[at] : list[at - 1];
  const next = after ? list[at + 1] : list[at];
  return orderBetween(before?.order, next?.order);
}

/** The order that puts `id` first among `siblings`. */
export function orderFirst(siblings: Ordered[], id: string): number {
  const list = sorted(siblings.filter((item) => item.id !== id));
  return orderBetween(undefined, list[0]?.order);
}

/** The order that puts `id` last among `siblings`. */
export function orderLast(siblings: Ordered[], id: string): number {
  const list = sorted(siblings.filter((item) => item.id !== id));
  return orderBetween(list.at(-1)?.order, undefined);
}

type Spot = { projectId: string; sectionId: string | null; parentId: string | null };

/** The tasks at one level of one list: same project, section, and parent. */
export function siblings(tasks: Task[], spot: Spot): Task[] {
  return tasks.filter(
    (task) =>
      task.projectId === spot.projectId &&
      task.sectionId === spot.sectionId &&
      task.parentId === spot.parentId
  );
}

function placement(spot: Spot, order: number): Placement {
  return {
    projectId: spot.projectId,
    sectionId: spot.sectionId ?? undefined,
    parentId: spot.parentId ?? undefined,
    order,
  };
}

/** A task dropped on another task's row: it becomes that task's sibling, next to it. */
export function dropOnTask(
  tasks: Task[],
  id: string,
  targetId: string,
  after: boolean
): Placement | null {
  const target = tasks.find((task) => task.id === targetId);
  if (!target || targetId === id) return null;
  return placement(target, orderNear(siblings(tasks, target), id, targetId, after));
}

/** A task dropped on a section's header or an empty group: the top of that group. */
export function dropInSection(
  tasks: Task[],
  id: string,
  projectId: string,
  sectionId: string | null
): Placement {
  const spot = { projectId, sectionId, parentId: null };
  return placement(spot, orderFirst(siblings(tasks, spot), id));
}

/** A task dropped on a project in the sidebar: the end of its tasks without a section. */
export function dropOnProject(tasks: Task[], id: string, projectId: string): Placement {
  const spot = { projectId, sectionId: null, parentId: null };
  return placement(spot, orderLast(siblings(tasks, spot), id));
}

const predecessors = new WeakMap<Task[], Map<string, Task>>();

/** Open rows indent under another open sibling. Completed rows can use any sibling. */
export function indentTargets(tasks: Task[]): ReadonlyMap<string, Task> {
  const cached = predecessors.get(tasks);
  if (cached) return cached;
  const last = new Map<string, Task>();
  const lastOpen = new Map<string, Task>();
  const targets = new Map<string, Task>();
  for (const task of sorted(tasks)) {
    const level = JSON.stringify([task.projectId, task.sectionId, task.parentId]);
    const open = task.completedAt === null;
    const above = (open ? lastOpen : last).get(level);
    if (above) targets.set(task.id, above);
    last.set(level, task);
    if (open) lastOpen.set(level, task);
  }
  predecessors.set(tasks, targets);
  return targets;
}

/**
 * Indent (Ctrl+]): the task becomes the last subtask of the task above it at the same
 * level. `null` when there is no task above.
 */
export function indent(tasks: Task[], id: string): Placement | null {
  const above = indentTargets(tasks).get(id);
  if (!above) return null;
  const spot = { projectId: above.projectId, sectionId: above.sectionId, parentId: above.id };
  return placement(spot, orderLast(siblings(tasks, spot), id));
}

/**
 * Outdent (Ctrl+[): the task leaves its parent and follows it, one level up. `null`
 * for a top-level task.
 */
export function outdent(tasks: Task[], id: string): Placement | null {
  const task = tasks.find((item) => item.id === id);
  const parent = task?.parentId ? tasks.find((item) => item.id === task.parentId) : undefined;
  if (!parent) return null;
  return placement(parent, orderNear(siblings(tasks, parent), id, parent.id, true));
}

/** The projects that share a parent (the Inbox stays out of the sidebar's tree). */
function peers(projects: Project[], parentId: string | null): Project[] {
  return projects.filter((project) => !project.inbox && project.parentId === parentId);
}

/** A project dropped on another in the sidebar: next to it, under the same parent. */
export function dropProject(
  projects: Project[],
  id: string,
  targetId: string,
  after: boolean
): { parentId: string | null; order: number } | null {
  const target = projects.find((project) => project.id === targetId);
  if (!target || target.inbox || targetId === id) return null;
  const parentId = target.parentId;
  return { parentId, order: orderNear(peers(projects, parentId), id, targetId, after) };
}

/** The order that puts project `id` last under `parentId` (Move to). */
export function lastProject(projects: Project[], id: string, parentId: string | null): number {
  return orderLast(peers(projects, parentId), id);
}
