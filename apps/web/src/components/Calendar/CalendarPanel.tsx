import type { CalendarView, Task } from "@taskies/wasm";
import { CalendarGrid } from "@web/components/Calendar/CalendarGrid";
import { CalendarNav } from "@web/components/Calendar/CalendarNav";
import { useCalendar } from "@web/components/Calendar/useCalendar";
import type { Defaults } from "@web/components/Shell/ui";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import type { Scope } from "@web/views/scope";
import { useState } from "react";

const VIEWS = ["week", "month", "year"] as const;

type CalendarPanelProps = {
  tasks: Task[];
  scope: Scope;
  defaults?: Defaults;
};

/** A page's own tasks on a calendar (`?view=calendar` on a project, a label, Today). */
export function CalendarPanel({ tasks, scope, defaults }: CalendarPanelProps) {
  const [view, setView] = useState<CalendarView>("month");
  const calendar = useCalendar(view);
  return (
    <div className="flex flex-col gap-3 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{calendar.title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <CalendarNav calendar={calendar} />
          <ViewSwitch views={VIEWS} value={view} onChange={setView} />
        </div>
      </div>
      <CalendarGrid
        calendar={calendar}
        tasks={tasks}
        scope={scope}
        onView={setView}
        defaults={defaults}
      />
    </div>
  );
}
