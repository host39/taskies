import { blockedHint } from "@web/components/TaskRow/completion";
import { toPriority } from "@web/views/priority";
import { LuCheck } from "react-icons/lu";

type TaskCheckProps = {
  title: string;
  checked: boolean;
  /** The tick shows while the completion animation runs. */
  ticking?: boolean;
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
  priority = 4,
  blocked = 0,
  onToggle,
  className,
}: TaskCheckProps) {
  return (
    <span
      className={`task-check has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${className ?? ""}`}
      data-done={checked}
      data-ticking={ticking}
      data-priority={toPriority(priority)}
      data-blocked={blocked > 0 && !checked}
      title={blocked > 0 && !checked ? blockedHint(blocked) : undefined}
    >
      <input
        type="checkbox"
        aria-label={`Complete ${title}`}
        aria-description={blocked > 0 && !checked ? blockedHint(blocked) : undefined}
        checked={checked || ticking}
        onChange={onToggle}
        className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-[inherit] focus-visible:outline-none"
      />
      <LuCheck aria-hidden size={11} strokeWidth={3.5} className="pointer-events-none" />
    </span>
  );
}
