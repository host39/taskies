import type { Task } from "@taskies/wasm";
import { useCompletion } from "@web/components/TaskRow/completion";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";

/**
 * A task's checkbox wired to completing it: softer while open subtasks hold the task back, and
 * ticking it then offers "Complete all".
 */
export function TaskToggle({ task, className }: { task: Task; className?: string }) {
  const { blocked, hasSubtasks, toggle } = useCompletion(task);
  return (
    <TaskCheck
      title={task.title}
      checked={task.completedAt !== null}
      priority={task.priority}
      recurring={task.recurrence != null}
      blocked={blocked}
      hasSubtasks={hasSubtasks}
      onToggle={() => void toggle()}
      className={className}
    />
  );
}
