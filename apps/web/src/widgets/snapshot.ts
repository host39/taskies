// What the Android home screen widgets show (`docs/widgets.md`): the app's lists, computed here
// with the same view rules the pages use (`views/select.ts`, the domain's `selectView`), so the
// widgets never apply task rules of their own. The app writes it to the widgets whenever the
// tasks change.

import type { Project, Section, Task } from "@taskies/wasm";
import path, { projectPath } from "@web/routes/path";
import { addDays, dueDateTime } from "@web/views/dates";
import { groupBySection } from "@web/views/sections";
import { inProject, inView, todaySections, UPCOMING_DAYS, upcomingDays } from "@web/views/select";
import { hideLater } from "@web/views/start";
import { buildTree, flatten } from "@web/views/tree";

/** The most tasks a list carries; a widget shows a few at a time. */
export const LIMIT = 50;

export type WidgetTask = {
  id: string;
  title: string;
  /** `YYYY-MM-DD`, or null for a task without a due date. */
  date: string | null;
  /** `HH:MM`, or null for an all-day task. */
  time: string | null;
  /** 1 (highest) to 4 (none). */
  priority: number;
  /** The task's project name. */
  project: string;
  recurring: boolean;
  occurrence?: string;
};

export type WidgetList = {
  /** `today`, `upcoming`, `inbox`, or a project id. */
  id: string;
  name: string;
  /** The app's address for the list (`/today`, `/projects/<id>`). */
  route: string;
  /** How many tasks the list holds, also past `LIMIT`. */
  total: number;
  tasks: WidgetTask[];
};

export type Snapshot = {
  /** The local date the lists were computed for, `YYYY-MM-DD`. */
  generated: string;
  lists: WidgetList[];
};

export type Records = { tasks: Task[]; projects: Project[]; sections: Section[] };

/** Parents before their subtasks, as the app's nested lists show them. */
function nested(tasks: Task[]): Task[] {
  return flatten(buildTree(tasks)).map((row) => row.task);
}

function list(
  id: string,
  name: string,
  route: string,
  tasks: Task[],
  names: Map<string, string>
): WidgetList {
  return {
    id,
    name,
    route,
    total: tasks.length,
    tasks: tasks.slice(0, LIMIT).map((task) => ({
      id: task.id,
      title: task.title,
      date: task.due?.date ?? null,
      time: task.due?.time ? task.due.time.slice(0, 5) : null,
      priority: task.priority,
      project: names.get(task.projectId) ?? "",
      recurring: Boolean(task.recurrence),
      ...(task.recurrence && task.due ? { occurrence: dueDateTime(task.due) } : {}),
    })),
  };
}

/** A project's open top-level tasks, by section, as its page orders them. */
function projectTasks(records: Records, projectId: string, today: string): Task[] {
  const open = hideLater(inProject(records.tasks, projectId), today, false).filter(
    (task) => task.parentId === null
  );
  const sections = records.sections.filter((section) => section.projectId === projectId);
  return groupBySection(open, sections).flatMap((group) => group.tasks);
}

/** The widgets' lists for `today` (`YYYY-MM-DD`): Today, Upcoming, Inbox, then each project. */
export function snapshot(records: Records, today: string): Snapshot {
  const { tasks, projects } = records;
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const sections = todaySections(tasks, today);
  const dates = Array.from({ length: UPCOMING_DAYS + 1 }, (_, index) => addDays(today, index));
  const upcoming = [
    ...nested(inView(tasks, { kind: "overdue" }, today)),
    ...upcomingDays(tasks, today, dates).flatMap((day) => nested(day.tasks)),
  ];
  const inbox = projects.find((project) => project.inbox);
  const lists = [
    list(
      "today",
      "Today",
      path.today,
      [...nested(sections.overdue), ...nested(sections.today)],
      names
    ),
    list("upcoming", "Upcoming", path.upcoming, upcoming, names),
  ];
  if (inbox) {
    lists.push(list("inbox", "Inbox", path.inbox, projectTasks(records, inbox.id, today), names));
  }
  for (const project of projects) {
    if (project.inbox) continue;
    lists.push(
      list(
        project.id,
        project.name,
        projectPath(project.id),
        projectTasks(records, project.id, today),
        names
      )
    );
  }
  return { generated: today, lists };
}
