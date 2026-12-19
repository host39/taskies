import type { CalendarDay, CalendarEntry, Task } from "@taskies/wasm";
import { CalendarItem } from "@web/components/Calendar/CalendarItem";
import { DayCell } from "@web/components/Calendar/DayCell";
import { dayNumber, minutes, weekdayNames } from "@web/views/calendar";
import { shortDate } from "@web/views/dates";
import { useEffect, useRef } from "react";
import { LuPlus } from "react-icons/lu";

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** The hour the time grid scrolls to when it opens. */
const FIRST_HOUR = 7;

/** The column template both grids share: hour labels, then seven days. */
const COLUMNS = "grid grid-cols-[3rem_repeat(7,minmax(0,1fr))]";

type WeekViewProps = {
  days: CalendarDay[];
  tasks: Map<string, Task>;
  today: string;
  onAdd: (date: string) => void;
};

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** The timed entries of a day, by the hour they start in. */
function byHour(entries: CalendarEntry[]): Map<number, CalendarEntry[]> {
  const hours = new Map<number, CalendarEntry[]>();
  for (const entry of entries) {
    if (!entry.time) continue;
    const hour = Math.floor(minutes(entry.time) / 60);
    hours.set(hour, [...(hours.get(hour) ?? []), entry]);
  }
  return hours;
}

/** Seven columns: all-day tasks at the top, timed tasks in a scrolling grid of hours. */
export function WeekView({ days, tasks, today, onAdd }: WeekViewProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const names = weekdayNames(days[0]?.date ?? today);
  const timed = days.map((day) => byHour(day.entries.filter((entry) => tasks.has(entry.id))));

  useEffect(() => {
    const element = scroller.current;
    const row = element?.querySelector<HTMLElement>(`[data-hour="${FIRST_HOUR}"]`);
    if (element && row) element.scrollTop = row.offsetTop;
  }, []);

  const item = (entry: CalendarEntry) => {
    const task = tasks.get(entry.id);
    return task ? (
      <CalendarItem key={`${entry.id}:${entry.date}`} entry={entry} task={task} />
    ) : null;
  };

  return (
    <div className="overflow-hidden rounded-lg border border-line">
      <div className={`${COLUMNS} gap-px overflow-y-hidden bg-line [scrollbar-gutter:stable]`}>
        <div className="bg-sidebar" />
        {days.map((day, index) => {
          const label = shortDate(day.date, today);
          return (
            <div
              key={day.date}
              className="group/day flex items-center gap-1 bg-sidebar px-2 py-1.5"
            >
              <span className="text-xs font-semibold text-muted">{names[index]}</span>
              <span
                className={`inline-flex size-6 items-center justify-center rounded-full text-xs ${day.date === today ? "calendar-today" : "text-fg"}`}
              >
                {dayNumber(day.date)}
              </span>
              <button
                type="button"
                className="calendar-add ml-auto"
                data-date={day.date}
                aria-label={`Add Task on ${label}`}
                onClick={() => onAdd(day.date)}
              >
                <LuPlus aria-hidden size={14} />
              </button>
            </div>
          );
        })}
        <div className="bg-canvas px-1 py-1 text-right text-[0.625rem] text-faint">All day</div>
        {days.map((day) => (
          <DayCell
            key={day.date}
            date={day.date}
            part="all-day"
            label={shortDate(day.date, today)}
            onAdd={() => onAdd(day.date)}
            className="flex min-h-10 flex-col gap-0.5 p-1"
          >
            {day.entries.filter((entry) => !entry.time).map((entry) => item(entry))}
          </DayCell>
        ))}
      </div>
      <div
        ref={scroller}
        className={`${COLUMNS} relative max-h-[60vh] gap-px overflow-y-auto border-t border-line bg-line [scrollbar-gutter:stable]`}
      >
        {HOURS.map((hour) => (
          <div key={hour} className="contents">
            <div
              data-hour={hour}
              className="bg-canvas px-1 pt-0.5 text-right text-[0.625rem] tabular-nums text-faint"
            >
              {hourLabel(hour)}
            </div>
            {days.map((day, index) => (
              <DayCell
                key={day.date}
                date={day.date}
                part={String(hour)}
                label={`${shortDate(day.date, today)} ${hourLabel(hour)}`}
                onAdd={() => onAdd(day.date)}
                className="flex min-h-10 flex-col gap-0.5 p-0.5"
              >
                {(timed[index]?.get(hour) ?? []).map((entry) => item(entry))}
              </DayCell>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
