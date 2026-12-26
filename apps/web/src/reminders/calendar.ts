import type { Account, Project, Reminder, Task } from "@taskies/wasm";
import { type Calendar, readState } from "@web/sync/caldav";

function key(reminder: Reminder): string {
  return reminder.kind === "beforeDue" ? `beforeDue:${reminder.minutes}` : reminder.kind;
}

// Only pre-mapping calendars use the wire UID as the local row ID. Once
// mappings exist, a bad or missing binding must never fall back to a raw UID.
function alarmTargets(calendar: Calendar): Map<string, string> | undefined {
  const ids = calendar.identities;
  if (ids === undefined) return undefined;
  const targets = new Map<string, string>();
  if (ids?.version !== 1 || !Array.isArray(ids.bindings)) return targets;
  const rows = new Set<string>();
  const uids = new Set<string>();
  for (const binding of ids.bindings) {
    if (
      typeof binding?.id !== "string" ||
      !binding.id ||
      typeof binding.uid !== "string" ||
      !binding.uid ||
      typeof binding.href !== "string" ||
      !binding.href ||
      calendar.state?.items?.[binding.href]?.taskId !== binding.uid ||
      targets.has(binding.href) ||
      uids.has(binding.uid) ||
      rows.has(binding.id)
    )
      return new Map();
    targets.set(binding.href, binding.id);
    rows.add(binding.id);
    uids.add(binding.uid);
  }
  return targets;
}

function importedAlarms(calendar: Calendar, held: Set<string>) {
  const targets = alarmTargets(calendar);
  const alarms = new Map<string, Reminder[]>();
  for (const entry of calendar.alarms ?? []) {
    if (held.has(entry.taskId)) continue;
    const id = targets === undefined ? entry.taskId : targets.get(entry.href);
    if (id) alarms.set(id, entry.reminders);
  }
  return alarms;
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

    for (const calendar of state.calendars) {
      if (owners.get(calendar.projectId) !== account.id || !Array.isArray(calendar.alarms))
        continue;
      const held = new Set(state.ambiguous);
      for (const move of state.moves ?? [])
        if (move?.from === calendar.projectId || move?.to === calendar.projectId) held.add(move.id);
      byProject.set(calendar.projectId, importedAlarms(calendar, held));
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
