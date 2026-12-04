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
import { addDays, dayHeading, shortDate } from "@web/views/dates";
import { sortHint } from "@web/views/options";
import { inView, UPCOMING_DAYS, upcomingDays } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

const VIEW = "upcoming";
/** Upcoming's tasks as a query, for sorting and grouping. */
const UPCOMING: Filter[] = [
  { kind: "or", filters: [{ kind: "overdue" }, { kind: "nextDays", days: UPCOMING_DAYS }] },
];

export default function UpcomingPage() {
  const { tasks } = useWorkspaceState();
  const { today } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const completed = options.showCompleted;
  const hint = sortHint(options);
  const layout = options.flat ? "flat" : "nested";
  const dates = useMemo(
    () => Array.from({ length: UPCOMING_DAYS + 1 }, (_, index) => addDays(today, index)),
    [today]
  );
  const days = useMemo(
    () => upcomingDays(tasks, today, dates, completed),
    [tasks, today, dates, completed]
  );
  const overdue = useMemo(
    () => inView(tasks, { kind: "overdue" }, today, completed),
    [tasks, today, completed]
  );
  const empty = overdue.length === 0 && days.every((day) => day.tasks.length === 0);

  const nothing = (
    <EmptyState title="Nothing planned for the next 7 days">
      Give a task a due date and it shows up here.
    </EmptyState>
  );

  if (hint) {
    return (
      <DensityContext.Provider value={options.compact}>
        <PageTitle page="Upcoming" />
        <ViewHeader
          title="Upcoming"
          subtitle="The next 7 days"
          actions={<ViewOptionsMenu settings={settings} />}
        />
        <SortHint text={hint} onManual={() => settings.change({ sort: [], group: "none" })} />
        <FilterLists
          filters={UPCOMING}
          options={options}
          list={VIEW}
          label="Upcoming"
          empty={nothing}
        />
      </DensityContext.Provider>
    );
  }

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Upcoming" />
      <ViewHeader
        title="Upcoming"
        subtitle="The next 7 days"
        actions={<ViewOptionsMenu settings={settings} />}
      />
      {empty && nothing}
      {overdue.length > 0 && (
        <section aria-labelledby="upcoming-overdue" className="mb-6">
          <h2 id="upcoming-overdue" className="section-heading">
            Overdue
          </h2>
          <TaskList label="Overdue" tasks={overdue} mixed layout={layout} />
        </section>
      )}
      {days.map(({ date, tasks: listed }) => {
        const heading = dayHeading(date, today);
        const id = `day-${date}`;
        return (
          <section key={date} aria-labelledby={id} className="mb-6">
            <h2 id={id} className="section-heading">
              {heading === shortDate(date, today) ? (
                heading
              ) : (
                <>
                  {shortDate(date, today)} <span className="font-normal text-muted">{heading}</span>
                </>
              )}
            </h2>
            <TaskList label={heading} tasks={listed} mixed layout={layout} defaults={{ date }} />
          </section>
        );
      })}
    </DensityContext.Provider>
  );
}
