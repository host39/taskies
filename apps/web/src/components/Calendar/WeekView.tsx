import { useDraggable } from "@dnd-kit/core";
import type { CalendarDay, CalendarEntry, Task } from "@taskies/wasm";
import { describeEntry } from "@web/components/Calendar/CalendarItem";
import { DayCell } from "@web/components/Calendar/DayCell";
import { useUi } from "@web/components/Shell/ui";
import { SourceTag, useSource } from "@web/components/TaskRow/source";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import { dayNumber, weekdayNames } from "@web/views/calendar";
import { shortDate, shortTime } from "@web/views/dates";
import { dragId } from "@web/views/drag";
import { LuGripVertical, LuPlus, LuRepeat } from "react-icons/lu";

type WeekViewProps = {
  days: CalendarDay[];
  tasks: Map<string, Task>;
  today: string;
  onAdd: (date: string) => void;
};

/** Seven columns of cards, a day each; a card dropped on another day moves to it. */
export function WeekView({ days, tasks, today, onAdd }: WeekViewProps) {
  const names = weekdayNames(days[0]?.date ?? today);
  return (
    <div className="week">
      {days.map((day, index) => {
        const label = shortDate(day.date, today);
        const entries = day.entries.filter((entry) => tasks.has(entry.id));
        return (
          <DayCell
            key={day.date}
            date={day.date}
            label={label}
            onAdd={() => onAdd(day.date)}
            className="week-day"
            today={day.date === today}
          >
            <h2 className="week-heading">
              <span className="sr-only">{label}</span>
              <span aria-hidden>{names[index]}</span>
              <strong aria-hidden>{dayNumber(day.date)}</strong>
              <span className="ml-auto">
                <span className="sr-only">, tasks: </span>
                {entries.length || ""}
              </span>
            </h2>
            {entries.map((entry) => {
              const task = tasks.get(entry.id);
              return task ? (
                <WeekCard key={`${entry.id}:${entry.date}`} entry={entry} task={task} />
              ) : null;
            })}
            <button
              type="button"
              className="add-row px-2 text-[0.8125rem]"
              data-date={day.date}
              aria-label={`Add Task on ${label}`}
              onClick={() => onAdd(day.date)}
            >
              <LuPlus aria-hidden size={14} />
              Add
            </button>
          </DayCell>
        );
      })}
    </div>
  );
}

/** A task on its day. A later occurrence of a recurring task only opens the task. */
function WeekCard({ entry, task }: { entry: CalendarEntry; task: Task }) {
  const { openTask } = useUi();
  const source = useSource(task);
  const draggable = useDraggable({
    id: dragId("task", task.id),
    data: { type: "task", id: task.id, label: task.title },
    disabled: entry.projected,
  });
  const { onKeyDown, ...pointer } = draggable.listeners ?? {};
  return (
    <div
      ref={entry.projected ? undefined : draggable.setNodeRef}
      className="week-card"
      data-projected={entry.projected || undefined}
      data-dragging={draggable.isDragging || undefined}
      {...(entry.projected ? {} : pointer)}
    >
      {entry.projected ? (
        <LuRepeat aria-hidden size={14} className="mt-0.5 shrink-0 text-muted" />
      ) : (
        <TaskToggle task={task} />
      )}
      <button
        type="button"
        data-open-task={entry.projected ? undefined : true}
        className="min-w-0 flex-1 rounded-sm text-left"
        aria-label={describeEntry(entry, task)}
        onClick={() => openTask(task.id)}
      >
        <span
          className={`block text-[0.8125rem] leading-[1.125rem] wrap-anywhere ${
            entry.completed ? "text-muted line-through" : entry.overdue ? "text-overdue" : ""
          }`}
        >
          {task.title}
        </span>
        {(entry.time || source) && (
          <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            {entry.time && <span className="tabular-nums">{shortTime(entry.time)}</span>}
            {source && <SourceTag app={source} />}
          </span>
        )}
      </button>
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
    </div>
  );
}
