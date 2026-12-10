import { toPriority } from "@web/views/priority";
import { LuCheck } from "react-icons/lu";

type TaskCheckProps = {
  title: string;
  checked: boolean;
  /** The tick shows while the completion animation runs. */
  ticking?: boolean;
  /** 1 (red) to 4 (none, grey): tints the ring and its fill. */
  priority?: number;
  onToggle: () => void;
  className?: string;
};

/** The round checkbox of a task: a real checkbox, drawn as a ring that fills when ticked. */
export function TaskCheck({
  title,
  checked,
  ticking = false,
  priority = 4,
  onToggle,
  className,
}: TaskCheckProps) {
  return (
    <span
      className={`task-check has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${className ?? ""}`}
      data-done={checked}
      data-ticking={ticking}
      data-priority={toPriority(priority)}
    >
      <input
        type="checkbox"
        aria-label={`Complete ${title}`}
        checked={checked || ticking}
        onChange={onToggle}
        className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-[inherit] focus-visible:outline-none"
      />
      <LuCheck aria-hidden size={11} strokeWidth={3.5} className="pointer-events-none" />
    </span>
  );
}
