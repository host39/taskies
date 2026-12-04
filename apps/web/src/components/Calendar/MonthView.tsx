import type { CalendarDay, Task } from "@taskies/wasm";
import { CalendarItem } from "@web/components/Calendar/CalendarItem";
import { DayCell } from "@web/components/Calendar/DayCell";
import { dayNumber, sameMonth, weekdayNames } from "@web/views/calendar";
import { shortDate } from "@web/views/dates";
import { LuPlus } from "react-icons/lu";

/** Entries a month cell shows before "+N more". */
const VISIBLE = 3;

type MonthViewProps = {
  days: CalendarDay[];
  tasks: Map<string, Task>;
  today: string;
  /** A date in the month shown; days of other months are muted. */
  anchor: string;
  onAdd: (date: string) => void;
  /** Opens the week of a crowded day. */
  onMore: (date: string) => void;
};

/** Six weeks of seven days, with up to three tasks a day and "+N more". */
export function MonthView({ days, tasks, today, anchor, onAdd, onMore }: MonthViewProps) {
  const names = weekdayNames(days[0]?.date ?? today);
  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="grid grid-cols-7 border-b border-line bg-sidebar" aria-hidden>
        {names.map((name) => (
          <div key={name} className="px-2 py-1.5 text-xs font-semibold text-muted">
            {name}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-px bg-line">
        {days.map((day) => {
          const label = shortDate(day.date, today);
          const shown = day.entries.filter((entry) => tasks.has(entry.id));
          const visible = shown.length > VISIBLE ? shown.slice(0, VISIBLE - 1) : shown;
          const more = shown.length - visible.length;
          return (
            <DayCell
              key={day.date}
              date={day.date}
              label={label}
              outside={!sameMonth(day.date, anchor)}
              onAdd={() => onAdd(day.date)}
              className="flex min-h-28 flex-col gap-0.5 p-1"
            >
              <div className="flex items-center justify-between">
                <span
                  className={`inline-flex size-6 items-center justify-center rounded-full text-xs ${
                    day.date === today
                      ? "calendar-today"
                      : sameMonth(day.date, anchor)
                        ? "text-fg"
                        : "text-faint"
                  }`}
                  aria-hidden
                >
                  {dayNumber(day.date)}
                </span>
                <button
                  type="button"
                  className="calendar-add"
                  data-date={day.date}
                  aria-label={`Add task on ${label}`}
                  onClick={() => onAdd(day.date)}
                >
                  <LuPlus aria-hidden size={14} />
                </button>
              </div>
              {visible.map((entry) => {
                const task = tasks.get(entry.id);
                return task ? (
                  <CalendarItem key={`${entry.id}:${entry.date}`} entry={entry} task={task} />
                ) : null;
              })}
              {more > 0 && (
                <button
                  type="button"
                  className="rounded px-1.5 text-left text-xs font-semibold text-muted hover:bg-hover hover:text-fg"
                  onClick={() => onMore(day.date)}
                  aria-label={`${more} more on ${label}`}
                >
                  +{more} more
                </button>
              )}
            </DayCell>
          );
        })}
      </div>
    </div>
  );
}
