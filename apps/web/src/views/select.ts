// What each page lists, built on the domain's views (`selectView`). Completed tasks leave every
// date view in the domain; "Show completed" asks the domain which view a completed task would be
// in if it were open, so the date rules stay in one place.

import { type DateView, selectView, type Task } from "@taskies/wasm";

/** Tasks in Upcoming: today and the 6 days after it. */
export const UPCOMING_DAYS = 6;

export type Tone = "overdue" | "today" | "later";

function pick(tasks: Task[], ids: string[]): Task[] {
  const wanted = new Set(ids);
  return tasks.filter((task) => wanted.has(task.id));
}

function reopened(tasks: Task[]): Task[] {
  return tasks
    .filter((task) => task.completedAt !== null)
    .map((task) => ({ ...task, completedAt: null }));
}

type TodaySections = { overdue: Task[]; today: Task[] };
type DateViews = {
  date: string;
  matches: Map<string, Task[]>;
  sections: Map<boolean, TodaySections>;
};

const dateViews = new WeakMap<Task[], DateViews>();

function forDate(tasks: Task[], date: string): DateViews {
  const cached = dateViews.get(tasks);
  if (cached?.date === date) return cached;
  const current: DateViews = { date, matches: new Map(), sections: new Map() };
  dateViews.set(tasks, current);
  return current;
}

/**
 * The tasks of a date view, in input order. With `completed`, the completed tasks that would be
 * in it if they were open follow the open ones.
 */
export function inView(tasks: Task[], view: DateView, today: string, completed = false): Task[] {
  const { matches } = forDate(tasks, today);
  const viewKey = view.kind === "upcoming" ? `upcoming:${view.days}` : view.kind;
  const key = completed ? `${viewKey}:completed` : viewKey;
  const cached = matches.get(key);
  if (cached) return cached;
  const listed = completed
    ? [...inView(tasks, view, today), ...pick(tasks, selectView(reopened(tasks), view, today))]
    : pick(tasks, selectView(tasks, view, today));
  matches.set(key, listed);
  return listed;
}

/** The tasks of a project: open ones, then completed ones when asked. */
export function inProject(tasks: Task[], projectId: string, completed = false): Task[] {
  const mine = tasks.filter((task) => task.projectId === projectId);
  const open = mine.filter((task) => task.completedAt === null);
  return completed ? [...open, ...mine.filter((task) => task.completedAt !== null)] : open;
}

/** "8 Open": the open tasks of a project, for its heading. */
export function openCount(tasks: Task[], projectId: string): string {
  return `${inProject(tasks, projectId).length} Open`;
}

/** Today's page: overdue tasks, then the rest due today. */
export function todaySections(tasks: Task[], today: string, completed = false): TodaySections {
  const { sections } = forDate(tasks, today);
  const cached = sections.get(completed);
  if (cached) return cached;
  const overdue = inView(tasks, { kind: "overdue" }, today, completed);
  const late = new Set(overdue.map((task) => task.id));
  const due = inView(tasks, { kind: "today" }, today, completed).filter(
    (task) => !late.has(task.id)
  );
  const result = { overdue, today: due };
  sections.set(completed, result);
  return result;
}

/** The tasks due after today, up to `days` days ahead, soonest first. */
export function nextDays(tasks: Task[], today: string, days: number, completed = false): Task[] {
  return inView(tasks, { kind: "upcoming", days }, today, completed)
    .filter((task) => task.due !== null && task.due.date > today)
    .sort((a, b) => dueKey(a).localeCompare(dueKey(b)));
}

/** Sorts by date, then time; a day's tasks without a time come first. */
function dueKey(task: Task): string {
  return `${task.due?.date ?? ""}T${task.due?.time ?? ""}`;
}

/** Upcoming's tasks by day, one entry for every day in the range (empty days included). */
export function upcomingDays(
  tasks: Task[],
  today: string,
  dates: string[],
  completed = false
): { date: string; tasks: Task[] }[] {
  const listed = inView(tasks, { kind: "upcoming", days: UPCOMING_DAYS }, today, completed);
  return dates.map((date) => ({ date, tasks: listed.filter((task) => task.due?.date === date) }));
}

/** How a due date reads: red when overdue, green for today, grey otherwise. */
export function dueTone(task: Task, today: string): Tone {
  const open = task.completedAt === null ? task : { ...task, completedAt: null };
  if (selectView([open], { kind: "overdue" }, today).length) return "overdue";
  if (selectView([open], { kind: "today" }, today).length) return "today";
  return "later";
}

/** Open-task counts for the sidebar. */
export function counts(tasks: Task[], today: string, inboxId: string) {
  const perProject = new Map<string, number>();
  for (const task of tasks) {
    if (task.completedAt === null) {
      perProject.set(task.projectId, (perProject.get(task.projectId) ?? 0) + 1);
    }
  }
  return {
    inbox: perProject.get(inboxId) ?? 0,
    today: inView(tasks, { kind: "today" }, today).length,
    projects: perProject,
  };
}
