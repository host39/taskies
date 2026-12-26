import type { Account, Project, Reminder, Task } from "@taskies/wasm";
import { readState } from "@web/sync/caldav";

function key(reminder: Reminder): string {
  return reminder.kind === "beforeDue" ? `beforeDue:${reminder.minutes}` : reminder.kind;
}

/**
 * A delivery-only view of the current tasks. Never save these copies as task rows.
 * Device reminders and their sound mode stay authoritative. Deduplicate only here,
 * so a matching private reminder survives a later calendar edit or removal.
 */
export function calendarDelivery(tasks: Task[], projects: Project[], accounts: Account[]): Task[] {
  const owners = new Map(projects.map((project) => [project.id, project.account]));
  const byProject = new Map<string, Map<string, Reminder[]>>();
  for (const account of accounts) {
    if (account.kind !== "caldav") continue;
    const state = readState(account.state);
    const held = new Set(state.ambiguous);
    for (const calendar of state.calendars) {
      if (owners.get(calendar.projectId) !== account.id || !Array.isArray(calendar.alarms))
        continue;
      byProject.set(
        calendar.projectId,
        new Map(
          calendar.alarms
            .filter((entry) => !held.has(entry.taskId))
            .map((entry) => [entry.taskId, entry.reminders])
        )
      );
    }
  }
  if (!byProject.size) return tasks;
  return tasks.map((task) => {
    const imported = byProject.get(task.projectId)?.get(task.id);
    if (!imported?.length) return task;
    const local = task.reminders ?? [];
    const seen = new Set(local.map(key));
    const extra: Reminder[] = [];
    for (const reminder of imported) {
      if (seen.has(key(reminder))) continue;
      seen.add(key(reminder));
      extra.push(reminder);
    }
    // Domain due() chooses the last trigger at a tied instant. Keep private reasons
    // last so calendar changes cannot stop or restart an active private repeat.
    return extra.length ? { ...task, reminders: [...extra, ...local] } : task;
  });
}
