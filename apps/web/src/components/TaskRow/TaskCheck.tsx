import { blockedHint } from "@web/components/TaskRow/completion";
import { toPriority } from "@web/views/priority";
import { LuCheck, LuRefreshCw } from "react-icons/lu";

type TaskCheckProps = {
  title: string;
  checked: boolean;
  /** The tick shows while the completion animation runs. */
  ticking?: boolean;
  recurring?: boolean;
  /** 1 (red) to 4 (none, grey): tints the ring and its fill. */
  priority?: number;
  /**
   * Open subtasks that hold the task back: the box is drawn softer (dashed and faded) and says
   * why, so it is clear before ticking that the task cannot be completed yet.
   */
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
      : undefined;

  return (
    <span
      className={`task-check has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${className ?? ""}`}
      data-done={checked}
      data-ticking={ticking}
      data-priority={toPriority(priority)}
      data-blocked={blockedNow}
      data-repeating={repeats || undefined}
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
      {repeats ? (
        <LuRefreshCw aria-hidden size={13} strokeWidth={2.3} className="pointer-events-none" />
      ) : (
        <LuCheck aria-hidden size={11} strokeWidth={3.5} className="pointer-events-none" />
      )}
    </span>
  );
}
