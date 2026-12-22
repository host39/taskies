import type { Group, Task } from "@taskies/wasm";
import { useCollapsed } from "@web/components/Shell/collapsed";
import { TaskRows, treeRows } from "@web/components/TaskList/TaskList";
import { TaskGroup } from "@web/components/View/TaskGroup";
import type { Row } from "@web/views/tree";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

type GroupedListProps = {
  /** The groups of one list, as `runFilter` returns them. */
  groups: Group[];
  /** A stable key for this list, so collapsed groups stay collapsed ("filter:1:0"). */
  list: string;
  /** The list's accessible name. */
  label: string;
  /** Subtasks as their own rows (`true`) or under their parents. */
  flat: boolean;
  /** Shows each task's project. */
  mixed?: boolean;
};

/**
 * One list of tasks in `runFilter`'s order. With grouping, each group has a header with its
 * count that collapses it; a list grouped by nothing has no header.
 */
export function GroupedList({ groups, list, label, flat, mixed = true }: GroupedListProps) {
  const { tasks } = useWorkspaceState();
  const keys = useCollapsed();
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const rows = (ids: string[]): Row[] => {
    const listed = ids.map((id) => byId.get(id)).filter((task): task is Task => !!task);
    if (flat) return listed.map((task) => ({ task, depth: 0, children: 0 }));
    return treeRows(listed, tasks, keys, null);
  };

  const single = groups.length === 1 && groups[0]?.key === "all";
  if (single) {
    return (
      <TaskRows rows={rows(groups[0]?.ids ?? [])} label={label} mixed={mixed} parents={flat} />
    );
  }
  return (
    <>
      {groups.map((group) => (
        <TaskGroup
          key={group.key}
          name={`${list}:${group.key}`}
          title={group.title}
          count={group.ids.length}
        >
          <TaskRows rows={rows(group.ids)} label={group.title} mixed={mixed} parents={flat} />
        </TaskGroup>
      ))}
    </>
  );
}
