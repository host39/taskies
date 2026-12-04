import type { Filter, Task, ViewOptions } from "@taskies/wasm";
import { useLists } from "@web/components/View/useLists";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

/**
 * The tasks a board shows: the view's queries run with its sort and "show completed" (as the
 * list does), every query's matches once, in order.
 */
export function useBoardTasks(
  filters: Filter[] | null,
  options: ViewOptions,
  tasks?: Task[]
): Task[] {
  const { tasks: all } = useWorkspaceState();
  const ungrouped = useMemo<ViewOptions>(() => ({ ...options, group: "none" }), [options]);
  const lists = useLists(filters, ungrouped, tasks);
  return useMemo(() => {
    const byId = new Map(all.map((task) => [task.id, task]));
    const seen = new Set<string>();
    const found: Task[] = [];
    for (const id of lists.flat().flatMap((group) => group.ids)) {
      const task = byId.get(id);
      if (task && !seen.has(id)) {
        seen.add(id);
        found.push(task);
      }
    }
    return found;
  }, [lists, all]);
}
