import type { Group, Task } from "@taskies/wasm";
import { toggleCollapsed, useCollapsed } from "@web/components/Shell/collapsed";
import { TaskRows, treeRows } from "@web/components/TaskList/TaskList";
import type { Row } from "@web/views/tree";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuChevronDown } from "react-icons/lu";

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
    <div className="space-y-4">
      {groups.map((group) => {
        const key = `group:${list}:${group.key}`;
        const collapsed = keys.has(key);
        const id = `group-${list}-${group.key}`.replace(/[^\w-]/g, "-");
        return (
          <section key={group.key} aria-labelledby={`${id}-heading`}>
            <h3 id={`${id}-heading`} className="section-heading">
              <button
                type="button"
                className="-ml-1 inline-flex size-5 items-center justify-center self-center rounded text-muted hover:bg-hover hover:text-fg"
                aria-expanded={!collapsed}
                aria-controls={id}
                aria-label={`${collapsed ? "Expand" : "Collapse"} ${group.title}`}
                onClick={() => toggleCollapsed(key)}
              >
                <LuChevronDown
                  aria-hidden
                  size={16}
                  className={`transition-transform ${collapsed ? "-rotate-90" : ""}`}
                />
              </button>
              <span className="truncate">{group.title}</span>
              <span className="text-xs font-normal text-muted">
                <span className="sr-only">, tasks: </span>
                {group.ids.length}
              </span>
            </h3>
            {!collapsed && (
              <div id={id}>
                <TaskRows rows={rows(group.ids)} label={group.title} mixed={mixed} parents={flat} />
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
