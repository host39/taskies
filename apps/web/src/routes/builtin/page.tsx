import type { Filter } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { TaskViews } from "@web/components/View/TaskViews";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";

type Builtin = { view: string; title: string; filters: Filter[]; empty: [string, string] };

/** The built-in views under "More" in the sidebar, each a fixed query. */
export const BUILTINS = {
  completed: {
    view: "completed",
    title: "Completed",
    filters: [{ kind: "completed" }],
    empty: ["Nothing completed yet", "Tasks you finish show up here, latest first."],
  },
  all: {
    view: "all",
    title: "All Tasks",
    filters: [{ kind: "all" }],
    empty: ["No tasks yet", "Tap the add button to create one."],
  },
  noDate: {
    view: "no-date",
    title: "No Due Date",
    filters: [{ kind: "noDate" }],
    empty: ["Every task has a date", "Tasks without a due date show up here."],
  },
} satisfies Record<string, Builtin>;

/** A built-in view: its query run with the view's sort and grouping. */
export function BuiltinPage({ view, title, filters, empty }: Builtin) {
  const settings = useViewOptions(view);
  const { options } = settings;
  const [scope, setScope] = useScope(settings);
  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page={title} />
      <ViewHeader title={title} actions={<ViewOptionsMenu settings={settings} />} />
      <FilterBar scope={scope} onChange={setScope} />
      <TaskViews
        view={view}
        layout="list"
        settings={settings}
        scope={scope}
        filters={filters}
        label={title}
        empty={<EmptyState title={empty[0]}>{empty[1]}</EmptyState>}
      />
    </DensityContext.Provider>
  );
}

export function CompletedPage() {
  return <BuiltinPage {...BUILTINS.completed} />;
}

export function AllTasksPage() {
  return <BuiltinPage {...BUILTINS.all} />;
}

export function NoDatePage() {
  return <BuiltinPage {...BUILTINS.noDate} />;
}
