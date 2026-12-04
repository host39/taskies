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
  const state = useWorkspaceState();
  const { today } = useUi();
  return useMemo(() => {
    if (!filters) return [];
    const data = {
      projects: state.projects,
      sections: state.sections,
      labels: state.labels,
      tasks: tasks ?? state.tasks,
      timeEntries: state.timeEntries,
    };
    return runFilter(
      withCompleted(filters, options.showCompleted),
      data,
      runOptions(today, options)
    );
  }, [
    filters,
    options,
    tasks,
    state.projects,
    state.sections,
    state.labels,
    state.tasks,
    state.timeEntries,
    today,
  ]);
}
