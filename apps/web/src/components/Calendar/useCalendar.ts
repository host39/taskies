import { type CalendarView, calendarRange } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { isTyping } from "@web/shortcuts";
import { calendarKey, periodTitle, step, WEEK_START } from "@web/views/calendar";
import { useCallback, useEffect, useMemo, useState } from "react";

/** Whether a key press belongs to something else: a text field, a dialog, or a modifier. */
function taken(event: KeyboardEvent): boolean {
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

/** The period a calendar shows: its dates and title, and previous, next and today (N, P, "."). */
export function useCalendar(view: CalendarView, active = true) {
  const { today } = useUi();
  const [anchor, setAnchor] = useState(today);
  const [selected, setSelected] = useState(today);
  const range = useMemo(() => calendarRange(view, anchor, WEEK_START), [view, anchor]);

  const show = useCallback((date: string) => {
    setAnchor(date);
    setSelected(date);
  }, []);
  const move = useCallback(
    (direction: -1 | 1) => show(step(view, anchor, direction)),
    [show, view, anchor]
  );

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      const action = taken(event) ? null : calendarKey(event.key);
      if (!action) return;
      event.preventDefault();
      if (action.kind === "step") move(action.direction);
      else show(today);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, move, show, today]);

  return {
    view,
    anchor,
    range,
    selected,
    setSelected,
    show,
    move,
    title: periodTitle(view, anchor, range),
  };
}

export type CalendarState = ReturnType<typeof useCalendar>;
