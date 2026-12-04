// Start dates (Tasks.org's "hide until"): an open task whose start date is after today waits out
// of the Inbox, project and label lists unless the list shows tasks starting later.

import type { Task } from "@taskies/wasm";

/** Whether an open task starts after `today` (`YYYY-MM-DD`). */
export function startsLater(task: Task, today: string): boolean {
  return task.completedAt === null && !!task.start && task.start.date > today;
}

/** The tasks to list: those starting later only when `show` is set. */
export function hideLater(tasks: Task[], today: string, show: boolean): Task[] {
  return show ? tasks : tasks.filter((task) => !startsLater(task, today));
}
