import { calendarRange } from "@taskies/wasm";
import {
  addMonths,
  datesIn,
  dayNumber,
  heat,
  MONTHS,
  sameMonth,
  WEEK_START,
  weekdayNames,
} from "@web/views/calendar";
import { daysBetween, shortDate } from "@web/views/dates";
import { useMemo } from "react";

type YearViewProps = {
  /** The first day of the year. */
  from: string;
  /** Tasks per day from `from`, one number per day. */
  counts: number[];
  today: string;
  /** Opens the week or month of a day. */
  onDay: (date: string) => void;
  /** Opens a month. */
  onMonth: (date: string) => void;
};

function taskCount(count: number): string {
  return count === 1 ? "1 task" : `${count} tasks`;
}

/** Twelve small months, each day shaded by how many tasks it has. */
export function YearView({ from, counts, today, onDay, onMonth }: YearViewProps) {
  const max = useMemo(() => counts.reduce((top, count) => Math.max(top, count), 0), [counts]);
  const months = useMemo(
    () =>
      MONTHS.map((name, index) => {
        const first = addMonths(from, index);
        return { name, first, dates: datesIn(calendarRange("month", first, WEEK_START)) };
      }),
    [from]
  );
  const names = weekdayNames(months[0]?.dates[0] ?? from);
  return (
    <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {months.map((month) => (
        <section key={month.first} aria-label={`${month.name} ${from.slice(0, 4)}`}>
          <button
            type="button"
            className="header-button mb-1 px-1 text-sm text-fg"
            onClick={() => onMonth(month.first)}
          >
            {month.name}
          </button>
          <div className="grid grid-cols-7 gap-0.5">
            {names.map((name) => (
              <span key={name} aria-hidden className="text-center text-[10px] text-faint">
                {name.slice(0, 1)}
              </span>
            ))}
            {month.dates.map((date) => {
              if (!sameMonth(date, month.first)) return <span key={date} aria-hidden />;
              const count = counts[daysBetween(from, date)] ?? 0;
              return (
                <button
                  key={date}
                  type="button"
                  className={`heat-day ${date === today ? "ring-2 ring-accent" : ""}`}
                  data-heat={heat(count, max)}
                  data-date={date}
                  aria-label={`${shortDate(date, today)}, ${taskCount(count)}`}
                  onClick={() => onDay(date)}
                >
                  {dayNumber(date)}
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
