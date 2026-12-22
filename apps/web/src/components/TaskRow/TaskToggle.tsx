import type { Task } from "@taskies/wasm";
import { useCompletion } from "@web/components/TaskRow/completion";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { useRole } from "@web/sync/hooks";

/**
 * A task's checkbox wired to completing it: softer while open subtasks hold the task back, and
 * ticking it then offers "Complete all".
 */
export function TaskToggle({ task, className }: { task: Task; className?: string }) {
  const { blocked, hasSubtasks, toggle } = useCompletion(task);
  const role = useRole(task.projectId);
  return (
    <TaskCheck
      task={task}
      checked={task.completedAt !== null}
      blocked={blocked}
      hasSubtasks={hasSubtasks}
      disabled={role === "viewer"}
      onToggle={() => void toggle()}
      className={className}
    />
  );
}
