import { type Filter, type Group, runFilter, type Task, type ViewOptions } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { runOptions } from "@web/views/filters";
import { withCompleted } from "@web/views/options";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

/**
 * Runs `filters` with a view's sort, grouping and "show completed": one list of groups per
 * query. `tasks` narrows the run to some tasks (a project's or a label's).
 */
export function useLists(
  filters: Filter[] | null,
  options: ViewOptions,
  tasks?: Task[]
): Group[][] {
  const { projects, sections, labels, tasks: all, timeEntries } = useWorkspaceState();
  const { today } = useUi();
  const { sort, group, showCompleted } = options;
  const listed = tasks ?? all;
  return useMemo(() => {
    if (!filters) return [];
    return runFilter(
      withCompleted(filters, showCompleted),
      { projects, sections, labels, tasks: listed, timeEntries },
      runOptions(today, { sort, group })
    );
  }, [filters, showCompleted, projects, sections, labels, listed, timeEntries, today, sort, group]);
}
