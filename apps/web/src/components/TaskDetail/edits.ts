// How an open task's fields are written: each change goes through the workspace (one undo step),
// and failures show in the error toast. The desktop panel and the phone sheet share it.

import type { Recurrence, Task, TaskPatch } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useState } from "react";

/** The title and notes as typed (saved on blur), and the writes of every other field. */
export function useEdits(task: Task) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);

  const save = (patch: TaskPatch) => run(() => workspace.updateTask(task.id, patch));

  return {
    title,
    setTitle,
    notes,
    setNotes,
    save,
    /** Saves a changed title; an empty one goes back to the stored title. */
    saveTitle: async () => {
      const trimmed = title.trim();
      if (!trimmed) {
        setTitle(task.title);
        return;
      }
      if (trimmed !== task.title) {
        if (!(await save({ title: trimmed }))) setTitle(task.title);
      }
    },
    saveNotes: () => {
      if (notes !== task.notes) save({ notes });
    },
    toggle: () => run(() => workspace.toggleTask(task.id)),
    move: (projectId: string, sectionId?: string) =>
      run(() => workspace.moveTask(task.id, { projectId, sectionId })),
    repeat: (recurrence: Recurrence | null) =>
      run(() => workspace.setRecurrence(task.id, recurrence)),
    completeForever: () => run(() => workspace.completeForever(task.id)),
    remove: () => run(() => workspace.deleteTask(task.id)),
  };
}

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
    toggle: (id: string) => run(() => workspace.toggleTask(id)),
    /** Adds a subtask; resolves to `false` when nothing was added. */
    add: (title: string) =>
      title.trim()
        ? run(() => workspace.addTask({ title: title.trim(), parentId: task.id }))
        : Promise.resolve(false),
  };
}
