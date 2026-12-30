import {
  SortableContext,
  type SortingStrategy,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { Task } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import { collapsedIds, useCollapsed } from "@web/components/Shell/collapsed";
import type { Defaults } from "@web/components/Shell/ui";
import { TaskRow } from "@web/components/TaskRow/TaskRow";
import { dragId } from "@web/views/drag";
import { buildTree, descendants, flatten, type Row } from "@web/views/tree";
import { useWorkspaceValue } from "@web/workspace/hooks";
import { useMemo } from "react";

const NONE: ReadonlySet<string> = new Set();
const LARGE_LIST_THRESHOLD = 200;

/**
 * The nested rows of a list: subtasks under their parents, minus collapsed children and the
 * subtasks of the task being dragged (`draggedId`).
 */
export function treeRows(
  tasks: Task[],
  all: Task[],
  keys: ReadonlySet<string>,
  draggedId: string | null
): Row[] {
  const hidden = draggedId ? new Set(descendants(all, draggedId)) : NONE;
  return flatten(buildTree(tasks), collapsedIds(keys, "task"), hidden);
}

/** `treeRows` for one list, kept in step with the workspace, collapse, and dragging. */
export function useTreeRows(tasks: Task[]): Row[] {
  const all = useWorkspaceValue((state) => state.tasks);
  const keys = useCollapsed();
  const dragging = useDragging();
  const draggedId = dragging?.type === "task" ? dragging.id : null;
  return useMemo(() => treeRows(tasks, all, keys, draggedId), [tasks, all, keys, draggedId]);
}

/**
 * Sorting across several groups of rows that share one sortable list (a project's sections):
 * rows shift to make room only while the task stays in its own group. A drop into another group
 * or onto a header shifts nothing; the target row draws a line instead (`TaskRow`).
 */
function groupStrategy(groups: string[][]): SortingStrategy {
  const group = groups.flatMap((rows, index) => rows.map(() => index));
  return (args) =>
    args.overIndex >= 0 && group[args.activeIndex] === group[args.overIndex]
      ? verticalListSortingStrategy(args)
      : null;
}

export function useTaskSorting(rowsByGroup: Row[][]) {
  // dnd-kit publishes a new context when its items or strategy change, even for title-only edits.
  const order = JSON.stringify(
    rowsByGroup.map((rows) => rows.map(({ task }) => dragId("task", task.id)))
  );
  return useMemo(() => {
    const groups: string[][] = JSON.parse(order);
    const items = groups.flat();
    return { items, strategy: groupStrategy(groups), large: items.length > LARGE_LIST_THRESHOLD };
  }, [order]);
}

type TaskRowsProps = {
  rows: Row[];
  /** The accessible name of the list ("Overdue", "Inbox"). */
  label: string;
  /** Rows can be dragged and indented; the caller provides the `SortableContext`. */
  sortable?: boolean;
  /** The surrounding sortable view can be large even if this section has few rows. */
  large?: boolean;
  /** Shows each task's project (views that mix projects). */
  mixed?: boolean;
  /** Shows each subtask's parent title (flat lists). */
  parents?: boolean;
};

/** A `<ul>` of task rows. */
export function TaskRows({
  rows,
  label,
  sortable = false,
  large = false,
  mixed = false,
  parents = false,
}: TaskRowsProps) {
  const projects = useWorkspaceValue((state) => (mixed ? state.projects : undefined));
  const tasks = useWorkspaceValue((state) => (parents ? state.tasks : undefined));
  const projectsById = useMemo(() => new Map(projects?.map((item) => [item.id, item])), [projects]);
  const titles = useMemo(() => new Map(tasks?.map((task) => [task.id, task.title])), [tasks]);
  const keys = useCollapsed();
  if (rows.length === 0) return null;
  return (
    <ul
      aria-label={label}
      className={large || rows.length > LARGE_LIST_THRESHOLD ? "task-rows-large" : undefined}
    >
      {rows.map((row) => (
        <ErrorBoundary part="task" key={row.task.id}>
          <TaskRow
            task={row.task}
            depth={row.depth}
            subtasks={row.children}
            collapsed={keys.has(`task:${row.task.id}`)}
            project={mixed ? projectsById.get(row.task.projectId) : undefined}
            parent={row.task.parentId ? titles.get(row.task.parentId) : undefined}
            sortable={sortable}
          />
        </ErrorBoundary>
      ))}
    </ul>
  );
}

type TaskListProps = {
  tasks: Task[];
  /** The accessible name of the list ("Overdue", "Inbox"). */
  label: string;
  /** What a task added at the bottom starts with; no "Add task" row when absent. */
  defaults?: Defaults;
  /**
   * `tree` nests subtasks and lets rows be dragged (one project's list); `nested` nests them
   * without dragging (views that mix projects); `flat` lists every task on its own row with its
   * parent's title.
   */
  layout?: "tree" | "nested" | "flat";
  /** Shows each task's project (views that mix projects). */
  mixed?: boolean;
};

/** A list of task rows with an "Add task" row at the bottom. */
export function TaskList({
  tasks,
  label,
  defaults,
  layout = "flat",
  mixed = false,
}: TaskListProps) {
  return (
    <div>
      {layout === "tree" ? (
        <TreeList tasks={tasks} label={label} />
      ) : layout === "nested" ? (
        <NestedList tasks={tasks} label={label} mixed={mixed} />
      ) : (
        <TaskRows
          rows={tasks.map((task) => ({ task, depth: 0, children: 0 }))}
          label={label}
          mixed={mixed}
          parents
        />
      )}
      {defaults && <AddTask defaults={defaults} />}
    </div>
  );
}

function NestedList({ tasks, label, mixed }: { tasks: Task[]; label: string; mixed: boolean }) {
  const rows = useTreeRows(tasks);
  return <TaskRows rows={rows} label={label} mixed={mixed} />;
}

function TreeList({ tasks, label }: { tasks: Task[]; label: string }) {
  const rows = useTreeRows(tasks);
  const { items, strategy } = useTaskSorting([rows]);
  return (
    <SortableContext id={`list:${label}`} items={items} strategy={strategy}>
      <TaskRows rows={rows} label={label} sortable />
    </SortableContext>
  );
}
