import { useDroppable } from "@dnd-kit/core";
import { useDragging } from "@web/components/Drag/useDragging";
import { dragId } from "@web/views/drag";
import type { ReactNode } from "react";

type DayCellProps = {
  /** `YYYY-MM-DD`. */
  date: string;
  /** The day in words, for drop announcements ("Mon 7 Dec"). */
  label: string;
  /** Adds a task on this day when the empty part of the cell is clicked. */
  onAdd: () => void;
  outside?: boolean;
  /** Marks today's column. */
  today?: boolean;
  className?: string;
  children?: ReactNode;
};

/** A day in a calendar grid: tasks dropped on it move to its date. */
export function DayCell({ date, label, onAdd, outside, today, className, children }: DayCellProps) {
  const dragging = useDragging();
  const { setNodeRef, isOver } = useDroppable({
    id: dragId("day", date),
    data: { type: "day", date, label },
  });
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the day's "+" button adds from the keyboard
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the empty day is a shortcut
    <div
      ref={setNodeRef}
      className={`calendar-day group/day ${className ?? ""}`}
      data-over={isOver && dragging?.type === "task"}
      data-outside={outside === true}
      data-today={today || undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) onAdd();
      }}
    >
      {children}
    </div>
  );
}
