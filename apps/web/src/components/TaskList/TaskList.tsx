import type { Task } from "@taskies/wasm";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import type { Defaults } from "@web/components/Shell/ui";
import { TaskRow } from "@web/components/TaskRow/TaskRow";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

type TaskListProps = {
  tasks: Task[];
  /** Shows each task's project (views that mix projects). */
  mixed?: boolean;
  /** What a task added at the bottom starts with; no "Add task" row when absent. */
  defaults?: Defaults;
  /** The accessible name of the list ("Overdue", "Inbox"). */
  label: string;
};

/** A list of task rows with an "Add task" row at the bottom. */
export function TaskList({ tasks, mixed = false, defaults, label }: TaskListProps) {
  const { projects } = useWorkspaceState();
  const byId = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);

  return (
    <div>
      {tasks.length > 0 && (
        <ul aria-label={label}>
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              project={mixed ? byId.get(task.projectId) : undefined}
            />
          ))}
        </ul>
      )}
      {defaults && <AddTask defaults={defaults} />}
    </div>
  );
}
