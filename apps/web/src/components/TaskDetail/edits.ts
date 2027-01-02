import type { Recurrence, Task, TaskPatch } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";

export function useEdits(task: Task) {
  const workspace = useWorkspace();
  const { run, deleteRecords } = useUi();

  return {
    save: (patch: TaskPatch) => run(() => workspace.updateTask(task.id, patch)),
    move: (projectId: string, sectionId?: string) =>
      run(() => workspace.moveTask(task.id, { projectId, sectionId })),
    repeat: (recurrence: Recurrence | null) =>
      run(() => workspace.setRecurrence(task.id, recurrence)),
    completeForever: () => run(() => workspace.completeForever(task.id)),
    remove: (onDeleted?: () => void) => deleteRecords({ kind: "task", id: task.id }, onDeleted),
  };
}

export type Edits = ReturnType<typeof useEdits>;

/** A task's direct subtasks, open ones first, the done count, and a way to add one. */
export function useSubtasks(task: Task) {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const { run } = useUi();
  const children = tasks.filter((item) => item.parentId === task.id);
  return {
    listed: [
      ...children.filter((item) => item.completedAt === null),
      ...children.filter((item) => item.completedAt !== null),
    ],
    ...progress(tasks, task.id),
    /** Adds a subtask; resolves to `false` when nothing was added. */
    add: (title: string) =>
      title.trim()
        ? run(() => workspace.addTask({ title: title.trim(), parentId: task.id }))
        : Promise.resolve(false),
  };
}
