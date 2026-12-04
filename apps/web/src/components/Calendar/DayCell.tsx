import { useDroppable } from "@dnd-kit/core";
import { useDragging } from "@web/components/Drag/useDragging";
import { dragId } from "@web/views/drag";
import type { ReactNode } from "react";

type DayCellProps = {
  /** `YYYY-MM-DD`. */
  date: string;
  /** The day in words, for drop announcements ("Mon 7 Dec"). */
  label: string;
  /** Tells apart several targets for one day (the week view's hour rows). */
  part?: string;
  /** Adds a task on this day when the empty part of the cell is clicked. */
  onAdd: () => void;
  outside?: boolean;
  className?: string;
  children?: ReactNode;
};

/** A day in a calendar grid: tasks dropped on it move to its date. */
export function DayCell({ date, label, part, onAdd, outside, className, children }: DayCellProps) {
  const dragging = useDragging();
  const { setNodeRef, isOver } = useDroppable({
    id: dragId("day", part ? `${date}/${part}` : date),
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
      onClick={(event) => {
        if (event.target === event.currentTarget) onAdd();
      }}
    >
      {children}
    </div>
  );
}
