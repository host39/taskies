import type { Filter, Task } from "@taskies/wasm";
import { HabitsCard } from "@web/components/Home/HabitsCard";
import { SyncCard } from "@web/components/Home/SyncCard";
import { TimerCard } from "@web/components/Home/TimerCard";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { DateDialog } from "@web/components/TaskSheet/DateDialog";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { TaskGroup } from "@web/components/View/TaskGroup";
import { TaskViews } from "@web/components/View/TaskViews";
import { LAYOUTS, useLayoutView } from "@web/components/View/useLayoutView";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import { settingsPath } from "@web/routes/path";
import { longDate } from "@web/views/dates";
import { changeHome, type HomeSection, NEXT_DAYS, useHome } from "@web/views/home";
import { nextDays, todaySections } from "@web/views/select";
import { useWorkspace } from "@web/workspace/hooks";
import { type ReactNode, useMemo, useState } from "react";
import { LuPlus } from "react-icons/lu";
import { Link } from "react-router-dom";

const VIEW = "today";
/** Today's tasks as a query, for sorting, grouping and the board. */
const TODAY: Filter[] = [{ kind: "or", filters: [{ kind: "overdue" }, { kind: "today" }] }];
const ALL: Filter[] = [{ kind: "all" }];

const CARDS: Partial<Record<HomeSection, ReactNode>> = {
  timer: <TimerCard key="timer" />,
  habits: <HabitsCard key="habits" />,
  sync: <SyncCard key="sync" />,
};

/** Home: what is overdue, due today and coming up, beside the timer, habits and sync. */
export default function TodayPage() {
  const { today, quickAdd } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const [layout, setLayout] = useLayoutView(VIEW, settings);
  const [scope, setScope] = useScope(settings);
  const { order, hidden } = useHome();
  const shown = order.filter((id) => !hidden.includes(id));
  const cards = layout === "list" ? shown.map((id) => CARDS[id]).filter(Boolean) : [];
  const defaults = { date: today };

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Today" />
      <ViewHeader
        title="Today"
        eyebrow={longDate(today)}
        actions={
          <>
            <ViewSwitch views={LAYOUTS} value={layout} onChange={setLayout} />
            <ViewOptionsMenu settings={settings} view={VIEW} />
            <Link to={settingsPath("home")} className="outline-button max-md:hidden">
              Customize Home
            </Link>
            <button
              type="button"
              className="solid-button max-md:hidden"
              onClick={() => quickAdd(defaults)}
            >
              <LuPlus aria-hidden size={15} />
              Add Task
            </button>
          </>
        }
      />
      <div className={cards.length ? "home-grid" : undefined}>
        <div className="min-w-0">
          <FilterBar scope={scope} onChange={setScope} />
          <TaskViews
            view={VIEW}
            layout={layout}
            settings={settings}
            scope={scope}
            filters={layout === "calendar" ? ALL : TODAY}
            label="Today"
            defaults={defaults}
            empty={<Clear />}
          >
            {(tasks) => <Sections tasks={tasks} shown={shown} completed={options.showCompleted} />}
          </TaskViews>
        </div>
        {cards.length > 0 && <div className="flex flex-col gap-4">{cards}</div>}
      </div>
    </DensityContext.Provider>
  );
}

function Clear() {
  return (
    <EmptyState title="All clear for today">Nothing due. Enjoy the rest of your day.</EmptyState>
  );
}

/** The list in its natural order: the sections the person keeps, in their order. */
function Sections({
  tasks,
  shown,
  completed,
}: {
  tasks: Task[];
  shown: HomeSection[];
  completed: boolean;
}) {
  const { today } = useUi();
  const { days } = useHome();
  const settings = useViewOptions(VIEW);
  const layout = settings.options.flat ? "flat" : "nested";
  const groups = useMemo(
    () => ({
      ...todaySections(tasks, today, completed),
      next: nextDays(tasks, today, days, completed),
    }),
    [tasks, today, days, completed]
  );
  const rows = (label: string, listed: Task[]) => (
    <TaskList label={label} tasks={listed} mixed layout={layout} />
  );
  const draw: Partial<Record<HomeSection, ReactNode>> = {
    overdue: groups.overdue.length > 0 && (
      <TaskGroup
        key="overdue"
        name="today:overdue"
        title="Overdue"
        count={groups.overdue.length}
        actions={<Reschedule tasks={groups.overdue} />}
      >
        {rows("Overdue", groups.overdue)}
      </TaskGroup>
    ),
    today: (
      <TaskGroup key="today" name="today:today" title="Today" count={groups.today.length}>
        {rows("Due today", groups.today)}
        {groups.today.length === 0 && groups.overdue.length === 0 && <Clear />}
      </TaskGroup>
    ),
    next: (
      <TaskGroup
        key="next"
        name="today:next"
        title={`Next ${days} Days`}
        count={groups.next.length}
        actions={
          <select
            aria-label="Days Ahead"
            className="outline-button"
            value={days}
            onChange={(event) => changeHome({ days: Number(event.target.value) })}
          >
            {NEXT_DAYS.map((value) => (
              <option key={value} value={value}>
                {`Next ${value} Days`}
              </option>
            ))}
          </select>
        }
      >
        {rows(`Next ${days} Days`, groups.next)}
      </TaskGroup>
    ),
  };
  return (
    <>
      {shown.map((id) => draw[id])}
      <AddTask defaults={{ date: today }} />
    </>
  );
}

/** Moves every overdue task to one day, in one undo step. */
function Reschedule({ tasks }: { tasks: Task[] }) {
  const workspace = useWorkspace();
  const { today, run } = useUi();
  const [open, setOpen] = useState(false);
  const listed = tasks.filter((task) => task.completedAt === null).map((task) => task.id);
  return (
    <>
      <button type="button" className="outline-button h-7 text-xs" onClick={() => setOpen(true)}>
        Reschedule
      </button>
      <DateDialog
        open={open}
        label="Reschedule Overdue Tasks"
        value={{ date: today, time: null }}
        dateOnly
        onSave={(due) => {
          setOpen(false);
          if (due) run(() => workspace.rescheduleTasks(listed, due.date));
        }}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
