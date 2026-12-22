import type { CalendarState } from "@web/components/Calendar/useCalendar";
import { useUi } from "@web/components/Shell/ui";
import { LuChevronLeft, LuChevronRight } from "react-icons/lu";

/** Previous, Today and next. */
export function CalendarNav({ calendar }: { calendar: CalendarState }) {
  const { today } = useUi();
  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        className="outline-button w-8 justify-center px-0 pointer-coarse:w-11"
        aria-label={`Previous ${calendar.view}`}
        onClick={() => calendar.move(-1)}
      >
        <LuChevronLeft aria-hidden size={16} />
      </button>
      <button type="button" className="outline-button" onClick={() => calendar.show(today)}>
        Today
      </button>
      <button
        type="button"
        className="outline-button w-8 justify-center px-0 pointer-coarse:w-11"
        aria-label={`Next ${calendar.view}`}
        onClick={() => calendar.move(1)}
      >
        <LuChevronRight aria-hidden size={16} />
      </button>
    </div>
  );
}
