// In-memory task list for the scaffold. Local-only storage (IndexedDB) replaces it in the next
// step; the operations already go through the shared domain so the rules stay the same.

import { completeTask, createTask, reopenTask, type Task } from "@taskies/wasm";

export const INBOX = "inbox";

export function addTask(tasks: Task[], title: string, id: string, now: number): Task[] {
  const order = tasks.length === 0 ? 0 : Math.max(...tasks.map((task) => task.order)) + 1;
  const task = createTask({ projectId: INBOX, title, notes: "", due: null, order }, id, now);
  return [...tasks, task];
}

export function toggleTask(tasks: Task[], id: string, now: number): Task[] {
  return tasks.map((task) => {
    if (task.id !== id) {
      return task;
    }
    return task.completedAt === null ? completeTask(task, now) : reopenTask(task, now);
  });
}
