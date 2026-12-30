// Subtasks as nested rows: builds the tree of a list of tasks and flattens it into the rows a
// list shows, skipping the children of collapsed tasks. Which tasks are in the list is decided
// before this (`select.ts`); a task whose parent is not in the list shows at the top level.

import type { Task } from "@taskies/wasm";

export type Node = { task: Task; children: Node[] };

/** A visible row: the task, how deep it is nested, and how many listed children it has. */
export type Row = { task: Task; depth: number; children: number };

/** The tasks as a tree. Siblings keep the order they have in `tasks`. */
export function buildTree(tasks: Task[]): Node[] {
  const nodes = new Map(tasks.map((task) => [task.id, { task, children: [] } as Node]));
  const roots: Node[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id) as Node;
    const parent = task.parentId ? nodes.get(task.parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * The rows to show, parents before their children. Children of a task in `collapsed` are left
 * out, and so is every task in `hidden` with its children (a task being dragged hides its
 * subtasks).
 */
export function flatten(
  nodes: Node[],
  collapsed: ReadonlySet<string> = new Set(),
  hidden: ReadonlySet<string> = new Set()
): Row[] {
  const rows: Row[] = [];
  const walk = (list: Node[], depth: number) => {
    for (const node of list) {
      if (hidden.has(node.task.id)) continue;
      rows.push({ task: node.task, depth, children: node.children.length });
      if (!collapsed.has(node.task.id)) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return rows;
}

const childrenBySnapshot = new WeakMap<Task[], Map<string, Task[]>>();
const NO_CHILDREN: readonly Task[] = [];

export function subtasks(tasks: Task[], id: string): readonly Task[] {
  let index = childrenBySnapshot.get(tasks);
  if (!index) {
    index = new Map();
    for (const task of tasks) {
      if (!task.parentId) continue;
      const children = index.get(task.parentId);
      if (children) children.push(task);
      else index.set(task.parentId, [task]);
    }
    childrenBySnapshot.set(tasks, index);
  }
  return index.get(id) ?? NO_CHILDREN;
}

export function descendantTasks(tasks: Task[], id: string): Task[] {
  const found: Task[] = [];
  const queue = [id];
  const seen = new Set(queue);
  for (const current of queue) {
    for (const task of subtasks(tasks, current)) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      found.push(task);
      queue.push(task.id);
    }
  }
  return found;
}

/** Ids of a task's subtasks at every level, from all tasks. Excludes `id` itself. */
export function descendants(tasks: Task[], id: string): string[] {
  return descendantTasks(tasks, id).map((task) => task.id);
}

/** How many direct subtasks a task has, and how many of them are completed ("2/5"). */
export function progress(tasks: Task[], id: string): { done: number; total: number } {
  const children = subtasks(tasks, id);
  let done = 0;
  for (const task of children) {
    if (task.completedAt !== null) done += 1;
  }
  return { done, total: children.length };
}
