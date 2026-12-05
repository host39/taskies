import type { CalendarDay, Task } from "@taskies/wasm";
import { CalendarItem } from "@web/components/Calendar/CalendarItem";
import { DayCell } from "@web/components/Calendar/DayCell";
import { dayNumber, sameMonth, weekdayNames } from "@web/views/calendar";
import { dayHeading, shortDate } from "@web/views/dates";
import { LuPlus } from "react-icons/lu";

type CompactViewProps = {
  days: CalendarDay[];
  tasks: Map<string, Task>;
  today: string;
  /** A date in the month shown, or `null` when every day counts as inside (a week). */
  anchor: string | null;
  selected: string;
  onSelect: (date: string) => void;
  onAdd: (date: string) => void;
};

/** Dots under a day, one per task up to three. */
function dots(count: number): number[] {
  return Array.from({ length: Math.min(3, count) }, (_, index) => index);
}

/** The phone layout: a small grid of days with dots, and the selected day's tasks below. */
export function CompactView({
  days,
  tasks,
  today,
  anchor,
  selected,
  onSelect,
  onAdd,
}: CompactViewProps) {
  const names = weekdayNames(days[0]?.date ?? today);
  const chosen = days.find((day) => day.date === selected) ?? days[0];
  const entries = (chosen?.entries ?? []).filter((entry) => tasks.has(entry.id));
  return (
    <div>
      <div className="grid grid-cols-7 gap-1">
        {names.map((name) => (
          <span key={name} aria-hidden className="text-center text-xs font-semibold text-muted">
            {name.slice(0, 2)}
          </span>
        ))}
        {days.map((day) => {
          const inside = anchor === null || sameMonth(day.date, anchor);
          const count = day.entries.length;
          return (
            <DayCell
              key={day.date}
              date={day.date}
              label={shortDate(day.date, today)}
              onAdd={() => onSelect(day.date)}
              className="rounded-md"
            >
              <button
                type="button"
                data-date={day.date}
                aria-pressed={day.date === chosen?.date}
                aria-label={`${shortDate(day.date, today)}, ${count} ${count === 1 ? "task" : "tasks"}`}
                className={`flex min-h-12 w-full flex-col items-center gap-0.5 rounded-md py-1 text-base aria-pressed:bg-active ${inside ? "text-fg" : "text-faint"}`}
                onClick={() => onSelect(day.date)}
              >
                <span
                  className={`inline-flex size-8 items-center justify-center rounded-full ${day.date === today ? "calendar-today" : ""}`}
                >
                  {dayNumber(day.date)}
                </span>
                <span aria-hidden className="flex h-1.5 gap-0.5">
                  {dots(count).map((dot) => (
                    <span key={dot} className="size-1.5 rounded-full bg-accent" />
                  ))}
                </span>
              </button>
            </DayCell>
          );
        })}
      </div>
      {chosen && (
        <section aria-labelledby="calendar-selected" className="mt-5">
          <div className="section-heading items-center justify-between">
            <h2 id="calendar-selected">
              {dayHeading(chosen.date, today)}
              {dayHeading(chosen.date, today) !== shortDate(chosen.date, today) && (
                <span className="ml-2 font-normal text-muted">{shortDate(chosen.date, today)}</span>
              )}
            </h2>
            <button type="button" className="header-button" onClick={() => onAdd(chosen.date)}>
              <LuPlus aria-hidden size={14} />
              Add task
            </button>
          </div>
          {entries.length === 0 ? (
            <p className="py-6 text-center text-base text-muted">Nothing due this day.</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {entries.map((entry) => {
                const task = tasks.get(entry.id);
                return task ? (
                  <li key={`${entry.id}:${entry.date}`}>
                    <CalendarItem
                      entry={entry}
                      task={task}
                      className="min-h-12 gap-2 rounded-lg px-3 py-0 text-base"
                    />
                  </li>
                ) : null;
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
