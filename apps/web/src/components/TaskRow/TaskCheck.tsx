import { describeRecurrence, type Task } from "@taskies/wasm";
import { blockedHint } from "@web/components/TaskRow/completion";
import { toPriority } from "@web/views/priority";
import { LuCheck, LuRepeat2 } from "react-icons/lu";

type TaskCheckProps = {
  task: Task;
  checked: boolean;
  /** The tick shows while the completion animation runs. */
  ticking?: boolean;
  hasSubtasks?: boolean;
  /** Open subtasks that hold the task back. */
  blocked?: number;
  /** Drawn, but not to tick: the task is in a list the user can only view. */
  disabled?: boolean;
  onToggle: () => void;
  className?: string;
};

/** The checkbox of a task: a real checkbox, drawn as a ring that fills when ticked. */
export function TaskCheck({
  task,
  checked,
  ticking = false,
  hasSubtasks = false,
  blocked = 0,
  disabled = false,
  onToggle,
  className,
}: TaskCheckProps) {
  const summary =
    task.recurrence && !checked && !ticking
      ? describeRecurrence(task.recurrence, task.due)
      : undefined;
  const repeats = summary !== undefined;
  const blockedNow = blocked > 0 && !checked;
  const instruction = blockedNow
    ? blockedHint(blocked)
    : repeats
      ? "Complete this occurrence and schedule the next"
      : hasSubtasks
        ? "Has subtasks"
        : undefined;

  const hint = [instruction, summary].filter(Boolean).join(". ") || undefined;

  return (
    <span
      className={`task-check has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${className ?? ""}`}
      data-done={checked}
      data-ticking={ticking}
      data-priority={toPriority(task.priority)}
      data-blocked={blockedNow}
      data-repeating={repeats || undefined}
      data-subtasks={hasSubtasks || undefined}
      title={hint}
    >
      <input
        type="checkbox"
        aria-label={`Complete ${task.title}`}
        aria-description={hint}
        checked={checked || ticking}
        disabled={disabled}
        onChange={onToggle}
        className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-[inherit] focus-visible:outline-none"
      />
      <span aria-hidden className="task-check-mark">
        {repeats ? <LuRepeat2 strokeWidth={1.8} /> : <LuCheck strokeWidth={2.8} />}
      </span>
    </span>
  );
}
