// Words and choices for the task defaults settings (#8). What a default does to a new task is the
// domain's job (`resolveDefaults`); this module only names the choices and reads them back.

import type {
  DueDefault,
  Reminder,
  ReminderMode,
  StartDefault,
  TaskDefaults,
  TimeDefault,
} from "@taskies/wasm";
import { shortDate, shortTime } from "@web/views/dates";

export type DueKind = DueDefault["kind"];
export type StartKind = StartDefault["kind"];

/** Due date choices, plus "in N days". */
export const DUE_CHOICES: readonly { value: DueKind; label: string }[] = [
  { value: "none", label: "No due date" },
  { value: "today", label: "Today" },
  { value: "tomorrow", label: "Tomorrow" },
  { value: "dayAfter", label: "Day after tomorrow" },
  { value: "nextWeek", label: "Next week" },
  { value: "inDays", label: "In a number of days" },
];

/** Start date choices: relative to today, or to the due date. */
export const START_CHOICES: readonly { value: StartKind; label: string }[] = [
  { value: "none", label: "No start date" },
  { value: "today", label: "Today" },
  { value: "tomorrow", label: "Tomorrow" },
  { value: "dayAfter", label: "Day after tomorrow" },
  { value: "nextWeek", label: "Next week" },
  { value: "inDays", label: "In a number of days" },
  { value: "dueDate", label: "Due date" },
  { value: "dueTime", label: "Due date and time" },
  { value: "beforeDue", label: "Days before due" },
];

export const MODE_CHOICES: readonly { value: ReminderMode; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "fiveTimes", label: "Five times" },
  { value: "nonstop", label: "Ring until dismissed" },
];

/** Units for "before due" reminders, in minutes. */
export const UNITS = [
  { value: 1, one: "minute", many: "minutes" },
  { value: 60, one: "hour", many: "hours" },
  { value: 1440, one: "day", many: "days" },
] as const;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function toDue(kind: DueKind, days: number): DueDefault {
  return kind === "inDays" ? { kind, days: Math.max(0, Math.floor(days)) } : { kind };
}

export function toStart(kind: StartKind, days: number): StartDefault {
  return kind === "inDays" || kind === "beforeDue"
    ? { kind, days: Math.max(0, Math.floor(days)) }
    : { kind };
}

export function describeDue(due: DueDefault): string {
  if (due.kind === "inDays") return `In ${plural(due.days, "day", "days")}`;
  return DUE_CHOICES.find((choice) => choice.value === due.kind)?.label ?? due.kind;
}

export function describeStart(start: StartDefault): string {
  if (start.kind === "inDays") return `In ${plural(start.days, "day", "days")}`;
  if (start.kind === "beforeDue") return `${plural(start.days, "day", "days")} before due`;
  return START_CHOICES.find((choice) => choice.value === start.kind)?.label ?? start.kind;
}

export function describeTime(time: TimeDefault): string {
  return time.kind === "at" ? time.time.slice(0, 5) : "No time";
}

/** A minute count in the largest unit it fits exactly. */
export function splitMinutes(minutes: number): { amount: number; unit: number } {
  const unit = [...UNITS].reverse().find((item) => minutes % item.value === 0) ?? UNITS[0];
  return { amount: minutes / unit.value, unit: unit.value };
}

export type ScheduledReminder = Extract<Reminder, { kind: "atDateTime" | "interval" }>;

export function isScheduledReminder(reminder: Reminder): reminder is ScheduledReminder {
  return reminder.kind === "atDateTime" || reminder.kind === "interval";
}

export function describeReminder(reminder: Reminder): string {
  switch (reminder.kind) {
    case "atStart":
      return "At start";
    case "atDue":
      return "When due";
    case "overdue":
      return "When overdue";
    case "atDateTime":
    case "interval": {
      const date = reminder.at.slice(0, 10);
      const time = reminder.at.slice(11);
      const label = `${shortDate(date)} ${time.endsWith(":00") ? shortTime(time) : time}`;
      if (reminder.kind === "atDateTime") return label;
      const { amount, unit } = splitMinutes(reminder.minutes);
      const name = UNITS.find((item) => item.value === unit) ?? UNITS[0];
      return `Every ${plural(amount, name.one, name.many)} from ${label}`;
    }
    case "beforeDue": {
      const { amount, unit } = splitMinutes(reminder.minutes);
      const name = UNITS.find((item) => item.value === unit) ?? UNITS[0];
      return `${plural(amount, name.one, name.many)} before due`;
    }
  }
}

export function describeReminders(reminders: Reminder[]): string {
  return reminders.length ? reminders.map(describeReminder).join(", ") : "No reminders";
}

export function describeMode(mode: ReminderMode): string {
  return MODE_CHOICES.find((choice) => choice.value === mode)?.label ?? mode;
}

/** Whether two reminders are the same entry. */
export function sameReminder(a: Reminder, b: Reminder): boolean {
  if (a.kind === "beforeDue") return b.kind === "beforeDue" && a.minutes === b.minutes;
  if (a.kind === "atDateTime") return b.kind === "atDateTime" && a.at === b.at;
  if (a.kind === "interval")
    return b.kind === "interval" && a.at === b.at && a.minutes === b.minutes;
  return a.kind === b.kind;
}

/**
 * The defaults a level falls back to: each field from the first level that sets it, labels from
 * every level. `levels` go nearest first (a project's global, then the app's).
 */
export function inherited(levels: TaskDefaults[]): TaskDefaults {
  const result: TaskDefaults = {};
  for (const level of [...levels].reverse()) {
    for (const [key, value] of Object.entries(level)) {
      if (value === undefined || key === "labels") continue;
      (result as Record<string, unknown>)[key] = value;
    }
  }
  const labels = levels.flatMap((level) => level.labels ?? []);
  result.labels = [...new Set(labels)];
  return result;
}
