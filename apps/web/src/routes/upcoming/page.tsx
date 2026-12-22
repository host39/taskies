import type { Filter, Task } from "@taskies/wasm";
import { useViewDetails } from "@web/assistant/view";
import { CalendarGrid } from "@web/components/Calendar/CalendarGrid";
import { CalendarNav } from "@web/components/Calendar/CalendarNav";
import { useCalendar } from "@web/components/Calendar/useCalendar";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { usePhone } from "@web/components/Shell/usePhone";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { TaskGroup } from "@web/components/View/TaskGroup";
import { TaskViews } from "@web/components/View/TaskViews";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import { loadView, saveView, type UpcomingView } from "@web/views/calendar";
import { addDays, dayHeading, shortDate } from "@web/views/dates";
import { inView, UPCOMING_DAYS, upcomingDays } from "@web/views/select";
import { useMemo, useState } from "react";

const VIEW = "upcoming";
const VIEWS = ["list", "week", "month", "year"] as const;
/** Upcoming's tasks as a query, for sorting and grouping. */
const UPCOMING: Filter[] = [
  { kind: "or", filters: [{ kind: "overdue" }, { kind: "nextDays", days: UPCOMING_DAYS }] },
];

/** What is due: a list of the next days, or a week, month or year with recurring tasks on every date. */
export default function UpcomingPage() {
  const phone = usePhone();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const [view, setView] = useState<UpcomingView>(() => loadView(phone ? "list" : "week"));
  const [scope, setScope] = useScope(settings);
  const list = view === "list";
  const calendar = useCalendar(list ? "week" : view, !list);
  const { range, selected } = calendar;
  const show = (next: UpcomingView) => {
    setView(next);
    saveView(next);
  };
  useViewDetails(
    useMemo(
      () => ({
        page: "Upcoming",
        mode: view,
        from: range.from,
        to: range.to,
        selected,
        filter: scope,
      }),
      [view, range, selected, scope]
    )
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Upcoming" />
      <ViewHeader
        title="Upcoming"
        aside={list ? "Next 7 Days" : calendar.title}
        actions={
          <>
            {list ? <ViewOptionsMenu settings={settings} /> : <CalendarNav calendar={calendar} />}
            <ViewSwitch views={VIEWS} value={view} onChange={show} />
          </>
        }
      />
      <FilterBar scope={scope} onChange={setScope} />
      {list ? (
        <TaskViews
          view={VIEW}
          layout="list"
          settings={settings}
          scope={scope}
          filters={UPCOMING}
          label="Upcoming"
          empty={<Nothing />}
        >
          {(tasks) => <Days tasks={tasks} completed={options.showCompleted} flat={options.flat} />}
        </TaskViews>
      ) : (
        <div className="pt-3">
          <CalendarGrid calendar={calendar} scope={scope} onView={show} />
        </div>
      )}
    </DensityContext.Provider>
  );
}

function Nothing() {
  return (
    <EmptyState title="Nothing planned for the next 7 days">
      Give a task a due date and it shows up here.
    </EmptyState>
  );
}

/** Overdue, then a group for each of the next days, the empty ones included. */
function Days({ tasks, completed, flat }: { tasks: Task[]; completed: boolean; flat: boolean }) {
  const { today } = useUi();
  const layout = flat ? "flat" : "nested";
  const days = useMemo(() => {
    const dates = Array.from({ length: UPCOMING_DAYS + 1 }, (_, index) => addDays(today, index));
    return upcomingDays(tasks, today, dates, completed);
  }, [tasks, today, completed]);
  const overdue = useMemo(
    () => inView(tasks, { kind: "overdue" }, today, completed),
    [tasks, today, completed]
  );
  return (
    <>
      {overdue.length === 0 && days.every((day) => day.tasks.length === 0) && <Nothing />}
      {overdue.length > 0 && (
        <TaskGroup name="upcoming:overdue" title="Overdue" count={overdue.length}>
          <TaskList label="Overdue" tasks={overdue} mixed layout={layout} />
        </TaskGroup>
      )}
      {days.map(({ date, tasks: listed }, index) => {
        const heading = dayHeading(date, today);
        const short = shortDate(date, today);
        return (
          <TaskGroup
            key={date}
            name={`upcoming:${index}`}
            title={short}
            aside={heading === short ? undefined : heading}
            count={listed.length || undefined}
          >
            <TaskList label={heading} tasks={listed} mixed layout={layout} defaults={{ date }} />
          </TaskGroup>
        );
      })}
    </>
  );
}
