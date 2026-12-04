import type { Filter } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterLists } from "@web/components/View/FilterLists";
import { SortHint } from "@web/components/View/SortHint";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { shortDate } from "@web/views/dates";
import { sortHint } from "@web/views/options";
import { todaySections } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

const VIEW = "today";
/** Today's tasks as a query, for sorting and grouping. */
const TODAY: Filter[] = [{ kind: "or", filters: [{ kind: "overdue" }, { kind: "today" }] }];

export default function TodayPage() {
  const { tasks } = useWorkspaceState();
  const { today } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const hint = sortHint(options);
  const sections = useMemo(
    () => todaySections(tasks, today, options.showCompleted),
    [tasks, today, options.showCompleted]
  );
  const empty = sections.overdue.length === 0 && sections.today.length === 0;
  const layout = options.flat ? "flat" : "nested";
  const clear = (
    <EmptyState title="All clear for today">Nothing due. Enjoy the rest of your day.</EmptyState>
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Today" />
      <ViewHeader
        title="Today"
        subtitle={shortDate(today, today)}
        actions={<ViewOptionsMenu settings={settings} />}
      />
      {hint ? (
        <>
          <SortHint text={hint} onManual={() => settings.change({ sort: [], group: "none" })} />
          <FilterLists filters={TODAY} options={options} list={VIEW} label="Today" empty={clear} />
        </>
      ) : (
        <>
          {sections.overdue.length > 0 && (
            <section aria-labelledby="overdue-heading" className="mb-6">
              <h2 id="overdue-heading" className="section-heading">
                Overdue
              </h2>
              <TaskList label="Overdue" tasks={sections.overdue} mixed layout={layout} />
            </section>
          )}
          <section aria-labelledby="today-heading">
            {sections.overdue.length > 0 && (
              <h2 id="today-heading" className="section-heading">
                {shortDate(today, today)} <span className="font-normal text-muted">Today</span>
              </h2>
            )}
            <TaskList
              label="Due today"
              tasks={sections.today}
              mixed
              layout={layout}
              defaults={{ date: today }}
            />
          </section>
          {empty && clear}
        </>
      )}
    </DensityContext.Provider>
  );
}
