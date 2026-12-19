import {
  type CalendarView,
  calendarCounts,
  calendarDays,
  calendarRange,
  subprojects,
  type Task,
} from "@taskies/wasm";
import { useViewDetails } from "@web/assistant/view";
import { CalendarFilters } from "@web/components/Calendar/CalendarFilters";
import { CompactView } from "@web/components/Calendar/CompactView";
import { MonthView } from "@web/components/Calendar/MonthView";
import { WeekView } from "@web/components/Calendar/WeekView";
import { YearView } from "@web/components/Calendar/YearView";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { NewTaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { isTyping } from "@web/shortcuts";
import {
  arrowTarget,
  type CalendarFilter,
  calendarKey,
  loadView,
  NO_FILTER,
  periodTitle,
  saveView,
  step,
  toOptions,
  VIEWS,
  WEEK_START,
} from "@web/views/calendar";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuChevronLeft, LuChevronRight } from "react-icons/lu";

const WIDE = "(min-width: 768px)";

/** Whether the window is wide enough for the full grids; true without a browser. */
function useWide(): boolean {
  const [wide, setWide] = useState(() => globalThis.matchMedia?.(WIDE).matches ?? true);
  useEffect(() => {
    const query = globalThis.matchMedia?.(WIDE);
    if (!query) return;
    const change = () => setWide(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return wide;
}

/** Whether a key press belongs to something else: a text field, a dialog, or a modifier. */
function taken(event: globalThis.KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    isTyping(event.target) ||
    document.querySelector("dialog[open]") !== null
  );
}

/** Week, month and year views of the tasks with a due date, recurring ones on every date. */
export default function CalendarPage() {
  const { tasks, projects } = useWorkspaceState();
  const { today } = useUi();
  const wide = useWide();
  const [view, setView] = useState<CalendarView>(loadView);
  const [anchor, setAnchor] = useState(today);
  const [selected, setSelected] = useState(today);
  const [filter, setFilter] = useState<CalendarFilter>(NO_FILTER);
  const [adding, setAdding] = useState<string | null>(null);
  const pending = useRef(false);

  const range = useMemo(() => calendarRange(view, anchor, WEEK_START), [view, anchor]);
  useViewDetails(
    useMemo(
      () => ({
        page: "Calendar",
        mode: view,
        from: range.from,
        to: range.to,
        selected,
        filter,
      }),
      [view, range, selected, filter]
    )
  );
  const options = useMemo(
    () => toOptions(filter, filter.projectId ? subprojects(projects, filter.projectId) : []),
    [filter, projects]
  );
  const byId = useMemo(() => new Map<string, Task>(tasks.map((task) => [task.id, task])), [tasks]);
  const days = useMemo(
    () => (view === "year" ? [] : calendarDays(tasks, range.from, range.to, today, options)),
    [view, tasks, range, today, options]
  );
  const counts = useMemo(
    () => (view === "year" ? calendarCounts(tasks, range.from, range.to, today, options) : []),
    [view, tasks, range, today, options]
  );

  const show = useCallback((next: CalendarView, date?: string) => {
    setView(next);
    saveView(next);
    if (date) {
      setAnchor(date);
      setSelected(date);
    }
  }, []);

  const move = useCallback(
    (direction: -1 | 1) => {
      const next = step(view, anchor, direction);
      setAnchor(next);
      setSelected(next);
    },
    [view, anchor]
  );

  const goToday = useCallback(() => {
    setAnchor(today);
    setSelected(today);
  }, [today]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const after = pending.current;
      pending.current = event.key.toLowerCase() === "g";
      const action = after || taken(event) ? null : calendarKey(event.key);
      if (!action) return;
      event.preventDefault();
      if (action.kind === "step") move(action.direction);
      else if (action.kind === "today") goToday();
      else show(action.view);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [move, goToday, show]);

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

  const compact = !wide && view !== "year";

  return (
    <>
      <PageTitle page="Calendar" />
      <ViewHeader
        title="Calendar"
        subtitle={periodTitle(view, anchor, range)}
        actions={<CalendarFilters filter={filter} onChange={setFilter} />}
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="icon-button"
            aria-label={`Previous ${view}`}
            onClick={() => move(-1)}
          >
            <LuChevronLeft aria-hidden size={18} />
          </button>
          <button
            type="button"
            className="secondary-button py-1 text-xs pointer-coarse:text-sm"
            onClick={goToday}
          >
            Today
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={`Next ${view}`}
            onClick={() => move(1)}
          >
            <LuChevronRight aria-hidden size={18} />
          </button>
        </div>
        <fieldset className="flex flex-wrap rounded-md bg-hover p-0.5">
          <legend className="sr-only">Calendar view</legend>
          {VIEWS.map((item) => (
            <button
              key={item.value}
              type="button"
              className="segment"
              aria-pressed={view === item.value}
              aria-keyshortcuts={item.key}
              onClick={() => show(item.value)}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the day buttons inside */}
      <div onKeyDown={onGridKey}>
        {view === "year" && (
          <YearView
            from={range.from}
            counts={counts}
            today={today}
            onDay={(date) => show(wide ? "week" : "month", date)}
            onMonth={(date) => show("month", date)}
          />
        )}
        {compact && (
          <CompactView
            days={days}
            tasks={byId}
            today={today}
            anchor={view === "month" ? anchor : null}
            selected={selected}
            onSelect={setSelected}
            onAdd={setAdding}
          />
        )}
        {!compact && view === "month" && (
          <MonthView
            days={days}
            tasks={byId}
            today={today}
            anchor={anchor}
            onAdd={setAdding}
            onMore={(date) => show("week", date)}
          />
        )}
        {!compact && view === "week" && (
          <WeekView days={days} tasks={byId} today={today} onAdd={setAdding} />
        )}
      </div>
      {adding && <NewTaskSheet defaults={{ date: adding }} onClose={() => setAdding(null)} />}
    </>
  );
}
