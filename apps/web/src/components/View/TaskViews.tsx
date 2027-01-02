import type { Filter, Task } from "@taskies/wasm";
import { Board } from "@web/components/Board/Board";
import { useBoardTasks } from "@web/components/Board/useBoardTasks";
import { CalendarPanel } from "@web/components/Calendar/CalendarPanel";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import type { Defaults } from "@web/components/Shell/ui";
import { FilterLists } from "@web/components/View/FilterLists";
import type { LayoutView } from "@web/components/View/useLayoutView";
import type { ViewSettings } from "@web/components/View/useViewOptions";
import { isManual } from "@web/views/options";
import { inScope, type Scope } from "@web/views/scope";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useMemo } from "react";

type TaskViewsProps = {
  view: string;
  layout: LayoutView;
  settings: ViewSettings;
  scope: Scope;
  /** The view's queries, run over `tasks` (every task when absent). */
  filters: Filter[];
  tasks?: Task[];
  /** The accessible name of the list. */
  label: string;
  /** The project, when the view is one project's. */
  projectId?: string;
  /** Shows each query above its list (saved filters with several queries). */
  headings?: boolean;
  /** What a new task starts with; no "Add Task" row under a sorted list when absent. */
  defaults?: Defaults;
  empty: ReactNode;
  /** The list in its manual order; without it the list always runs the query. */
  children?: (tasks: Task[]) => ReactNode;
};

/** A view's tasks as a list, a board or a calendar, narrowed by its filter bar. */
export function TaskViews({
  view,
  layout,
  settings,
  scope,
  filters,
  tasks,
  label,
  projectId,
  headings = false,
  defaults,
  empty,
  children,
}: TaskViewsProps) {
  const { tasks: all, projects } = useWorkspaceState();
  const { options } = settings;
  const { accountId, projectId: scopeProjectId, labelId, priority } = scope;
  const base = tasks ?? all;
  const scopeProjects = accountId !== undefined || scopeProjectId ? projects : null;
  const listed = useMemo(
    () =>
      inScope(
        base,
        { accountId, projectId: scopeProjectId, labelId, priority },
        scopeProjects ?? []
      ),
    [base, accountId, scopeProjectId, labelId, priority, scopeProjects]
  );
  const matches = useBoardTasks(layout === "list" ? null : filters, options, listed);
  const mixed = projectId === undefined;

  if (layout === "calendar") {
    return <CalendarPanel tasks={matches} scope={scope} defaults={defaults} />;
  }
  if (layout === "board") {
    return (
      <Board
        view={view}
        settings={settings}
        tasks={matches}
        label={label}
        projectId={projectId}
        mixed={mixed}
      />
    );
  }
  if (children && isManual(options)) return children(listed);
  return (
    <>
      <FilterLists
        filters={filters}
        options={options}
        tasks={listed}
        list={view}
        label={label}
        headings={headings}
        mixed={mixed}
        empty={empty}
      />
      {defaults && <AddTask defaults={defaults} />}
    </>
  );
}
