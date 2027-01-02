import {
  type CalendarView,
  calendarCounts,
  calendarDays,
  subprojects,
  type Task,
} from "@taskies/wasm";
import { CompactView } from "@web/components/Calendar/CompactView";
import { MonthView } from "@web/components/Calendar/MonthView";
import type { CalendarState } from "@web/components/Calendar/useCalendar";
import { WeekView } from "@web/components/Calendar/WeekView";
import { YearView } from "@web/components/Calendar/YearView";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { usePhone } from "@web/components/Shell/usePhone";
import { arrowTarget, toOptions } from "@web/views/calendar";
import { inSource, type Scope } from "@web/views/scope";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type KeyboardEvent, useMemo } from "react";

type CalendarGridProps = {
  calendar: CalendarState;
  /** Tasks already filtered by the source, or use the workspace tasks when absent. */
  tasks?: Task[];
  scope: Scope;
  /** Opens a week or month from a crowded day or the year. */
  onView: (view: CalendarView) => void;
  /** What a task added on a day starts with, besides its date. */
  defaults?: Defaults;
};

/** The days of a week, month or year with their tasks, recurring ones on every date. */
export function CalendarGrid({ calendar, tasks, scope, onView, defaults }: CalendarGridProps) {
  const { tasks: all, projects } = useWorkspaceState();
  const { today, quickAdd } = useUi();
  const phone = usePhone();
  const { view, anchor, range, selected } = calendar;
  const { from, to } = range;
  const yearly = view === "year";
  const { accountId, completed, labelId, priority, projectId } = scope;
  const base = tasks ?? all;
  const sourceProjects = !tasks && accountId !== undefined ? projects : null;
  const scopeProjects = projectId ? projects : null;
  const listed = useMemo(
    () => (sourceProjects ? inSource(base, accountId, sourceProjects) : base),
    [base, accountId, sourceProjects]
  );
  const options = useMemo(
    () =>
      toOptions(
        { completed, labelId, priority, projectId },
        scopeProjects ? subprojects(scopeProjects, projectId) : []
      ),
    [completed, labelId, priority, projectId, scopeProjects]
  );
  const byId = useMemo(() => new Map(listed.map((task) => [task.id, task])), [listed]);
  const days = useMemo(
    () => (yearly ? [] : calendarDays(listed, from, to, today, options)),
    [yearly, listed, from, to, today, options]
  );
  const counts = useMemo(
    () => (yearly ? calendarCounts(listed, from, to, today, options) : []),
    [yearly, listed, from, to, today, options]
  );
  const add = (date: string) => quickAdd({ ...defaults, date });
  const open = (next: CalendarView, date: string) => {
    calendar.show(date);
    onView(next);
  };

  /** Arrow keys move focus between the days of a grid. */
  const onGridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const date = (event.target as HTMLElement).dataset?.date;
    const next = date ? arrowTarget(event.key, date) : null;
    if (!next) return;
    const target = event.currentTarget.querySelector<HTMLElement>(`[data-date="${next}"]`);
    if (!target) return;
    event.preventDefault();
    target.focus();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the day buttons inside
    <div onKeyDown={onGridKey}>
      {yearly ? (
        <YearView
          from={from}
          counts={counts}
          today={today}
          onDay={(date) => open(phone ? "month" : "week", date)}
          onMonth={(date) => open("month", date)}
        />
      ) : phone ? (
        <CompactView
          days={days}
          tasks={byId}
          today={today}
          anchor={view === "month" ? anchor : null}
          selected={selected}
          onSelect={calendar.setSelected}
          onAdd={add}
        />
      ) : view === "month" ? (
        <MonthView
          days={days}
          tasks={byId}
          today={today}
          anchor={anchor}
          onAdd={add}
          onMore={(date) => open("week", date)}
        />
      ) : (
        <WeekView days={days} tasks={byId} today={today} onAdd={add} />
      )}
    </div>
  );
}
