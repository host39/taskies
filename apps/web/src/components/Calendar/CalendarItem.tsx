import { useDraggable } from "@dnd-kit/core";
import type { CalendarEntry, Task } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { shortTime } from "@web/views/dates";
import { dragId } from "@web/views/drag";
import { priorityColor } from "@web/views/priority";
import type { CSSProperties } from "react";
import { LuGripVertical, LuRepeat } from "react-icons/lu";

type CalendarItemProps = {
  entry: CalendarEntry;
  task: Task;
  className?: string;
};

/** What a screen reader hears for an entry: its title, time, and state. */
export function describeEntry(entry: CalendarEntry, task: Task): string {
  const parts = [task.title];
  if (entry.time) parts.push(`at ${shortTime(entry.time)}`);
  if (entry.projected) parts.push("repeats");
  if (entry.overdue) parts.push("overdue");
  if (entry.completed) parts.push("completed");
  return parts.join(", ");
}

export function useCalendarDrag(entry: CalendarEntry, task: Task) {
  return useDraggable({
    // Disabled projections also register with dnd-kit, so they cannot share the actual task's ID.
    id: entry.projected
      ? `calendar-occurrence:${JSON.stringify([task.id, entry.date])}`
      : dragId("task", task.id),
    data: { type: "task", id: task.id, label: task.title },
    disabled: entry.projected,
  });
}

/**
 * A task on a calendar day. A click opens the task. The real entry drags to another day (mouse,
 * touch, or its keyboard handle); a projected occurrence of a recurring task is read-only.
 */
export function CalendarItem({ entry, task, className }: CalendarItemProps) {
  const { openTask } = useUi();
  const draggable = useCalendarDrag(entry, task);
  const { onKeyDown, ...pointer } = draggable.listeners ?? {};
  const style = { "--edge": priorityColor(task.priority) } as CSSProperties;
  return (
    <div
      ref={entry.projected ? undefined : draggable.setNodeRef}
      className={`calendar-item ${className ?? ""}`}
      style={style}
      data-projected={entry.projected}
      data-overdue={entry.overdue}
      data-completed={entry.completed}
      data-dragging={draggable.isDragging}
    >
      {!entry.projected && (
        <button
          type="button"
          ref={draggable.setActivatorNodeRef}
          className="sr-only focus:not-sr-only focus:inline-flex focus:text-faint"
          {...draggable.attributes}
          onKeyDown={(event) => onKeyDown?.(event)}
          aria-label={`Move ${task.title} to another day`}
        >
          <LuGripVertical aria-hidden size={12} />
        </button>
      )}
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1 self-stretch text-left"
        aria-label={describeEntry(entry, task)}
        onClick={() => openTask(task.id)}
        {...(entry.projected ? {} : pointer)}
      >
        {entry.time && (
          <span className="shrink-0 tabular-nums text-muted">{shortTime(entry.time)}</span>
        )}
        {entry.projected && <LuRepeat aria-hidden size={11} className="shrink-0" />}
        <span className="truncate">{task.title}</span>
      </button>
    </div>
  );
}
