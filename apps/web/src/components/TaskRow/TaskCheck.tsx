import { blockedHint } from "@web/components/TaskRow/completion";
import { toPriority } from "@web/views/priority";
import { LuCheck, LuRefreshCw } from "react-icons/lu";

type TaskCheckProps = {
  title: string;
  checked: boolean;
  /** The tick shows while the completion animation runs. */
  ticking?: boolean;
  recurring?: boolean;
  hasSubtasks?: boolean;
  /** 1 (red) to 4 (none, grey): tints the ring and its fill. */
  priority?: number;
  /** Open subtasks that hold the task back. */
  blocked?: number;
  onToggle: () => void;
  className?: string;
};

/** The checkbox of a task: a real checkbox, drawn as a ring that fills when ticked. */
export function TaskCheck({
  title,
  checked,
  ticking = false,
  recurring = false,
  hasSubtasks = false,
  priority = 4,
  blocked = 0,
  onToggle,
  className,
}: TaskCheckProps) {
  const repeats = recurring && !checked && !ticking;
  const blockedNow = blocked > 0 && !checked;
  const hint = blockedNow
    ? blockedHint(blocked)
    : repeats
      ? "Complete this occurrence and schedule the next"
      : hasSubtasks
        ? "Has subtasks"
        : undefined;

  return (
    <span
      className={`task-check has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${className ?? ""}`}
      data-done={checked}
      data-ticking={ticking}
      data-priority={toPriority(priority)}
      data-blocked={blockedNow}
      data-repeating={repeats || undefined}
      data-subtasks={hasSubtasks || undefined}
      title={hint}
    >
      <input
        type="checkbox"
        aria-label={`Complete ${title}`}
        aria-description={hint}
        checked={checked || ticking}
        onChange={onToggle}
        className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-[inherit] focus-visible:outline-none"
      />
      <span aria-hidden className="task-check-mark">
        {repeats ? <LuRefreshCw strokeWidth={1.8} /> : <LuCheck strokeWidth={2.8} />}
      </span>
    </span>
  );
}
