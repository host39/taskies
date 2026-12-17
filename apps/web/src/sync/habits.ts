import type { PushChange, SyncRecord, SyncResponse } from "@taskies/contracts";
import {
  createTask,
  type HabitSchedule,
  type Link,
  planHabit,
  type Task,
  updateTask,
} from "@taskies/wasm";
import { localDate } from "@web/views/dates";
import { z } from "zod";

const day = z.iso.date().refine((value) => value >= "1900-01-01" && value <= "2100-12-31");
const schedule = z.object({
  starts: day,
  cadence: z.enum(["daily", "alternate", "days", "weekly", "custom"]),
  days: z.array(z.int().min(0).max(6)).max(7),
  target: z.int().min(1).max(7),
  perDay: z.int().min(1).max(20),
  interval: z.int().min(1).max(365).optional(),
  rule: z.string().max(80),
}) satisfies z.ZodType<HabitSchedule>;
const reference = z.strictObject({
  app: z.enum(["habits", "taskies", "milestones"]),
  server: z.string().max(2048),
  id: z.string().min(1).max(200),
});
const habit = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(120),
  archived: z.boolean(),
  schedules: z.array(schedule).min(1).max(3660),
  links: z.array(reference).max(32).default([]),
});
const recordedAt = z.iso.datetime({ offset: true });
const event = z.object({
  id: z.string(),
  habitId: z.string(),
  day,
  recordedAt: z
    .string()
    .max(35)
    .refine((value) => recordedAt.safeParse(value.toUpperCase()).success),
});
export type Habit = z.infer<typeof habit>;
export type Binding = { server: string; owner: string; userId: string; taskies: string };
export type Selection = { habitId: string; taskId: string; projectId: string };

async function digest(values: (string | number)[]) {
  const data = new TextEncoder().encode(JSON.stringify(values));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(hash, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function taskId(binding: Binding, id: string) {
  return `habits-${await digest([binding.taskies, binding.owner, binding.server, binding.userId, "habits", id])}`;
}

export function matches(link: Link, server: string, id: string) {
  return link.app === "habits" && link.server === server && link.id === id;
}

export function detached(task: Task, server: string, id: string, now: number): Task {
  const links = task.links?.filter((link) => !matches(link, server, id));
  return { ...task, links, recurrence: null, updatedAt: now };
}

/** Fold a page by revision. A conflict winner can also occur in the pull. */
export function applyPage(
  rows: SyncRecord[],
  page: SyncResponse,
  push: PushChange[]
): SyncRecord[] {
  const latest = new Map(rows.map((row) => [row.kind + row.id, row]));
  function store(row: SyncRecord) {
    if ((latest.get(row.kind + row.id)?.seq ?? -1) >= row.seq) return;
    if (row.data !== null) {
      const parsed = row.kind === "habits" ? habit.parse(row.data) : event.parse(row.data);
      if (parsed.id !== row.id) throw new Error("Habits returned a mismatched record.");
    }
    latest.set(row.kind + row.id, row);
  }
  const sent = new Map(push.map((change) => [change.kind + change.id, change]));
  for (const { kind, id, seq } of page.accepted) {
    const change = sent.get(kind + id);
    if (!change) throw new Error("Unexpected Habits acknowledgement.");
    store({ kind, id, seq, updatedAt: change.updatedAt, data: change.data });
  }
  for (const { kind, id, current } of page.rejected) if (current) store({ kind, id, ...current });
  for (const row of page.pull) store(row);
  return [...latest.values()];
}

export class History {
  readonly habits = new Map<string, Habit>();
  private readonly events = new Map<string, Map<string, string>>();
  private readonly rows = new Map<string, SyncRecord>();

  constructor(records: SyncRecord[], pending: PushChange[]) {
    for (const row of records) this.rows.set(row.kind + row.id, row);
    for (const row of [...records, ...pending]) {
      if (!row.data) continue;
      if (row.kind === "habits") {
        const item = habit.parse(row.data);
        this.habits.set(item.id, item);
      } else {
        const entry = event.parse(row.data);
        let days = this.events.get(entry.habitId);
        if (!days) {
          days = new Map();
          this.events.set(entry.habitId, days);
        }
        days.set(entry.id, entry.day);
      }
    }
  }

  reference(
    binding: Binding,
    selection: Selection,
    add: boolean,
    now: number
  ): PushChange | undefined {
    const row = this.rows.get(`habits${selection.habitId}`);
    const item = this.habits.get(selection.habitId);
    if (!row?.data || !item || typeof row.data !== "object" || Array.isArray(row.data)) {
      if (add) throw new Error("This habit no longer exists.");
      return;
    }
    const ref: Link = { app: "taskies", server: binding.taskies, id: selection.taskId };
    const keep = item.links.filter(
      (link) => link.app !== ref.app || link.server !== ref.server || link.id !== ref.id
    );
    if ((keep.length !== item.links.length) === add) return;
    const links = add ? [...keep, ref] : keep;
    if (links.length > 32) throw new Error("This habit already has 32 links.");
    return {
      kind: "habits",
      id: item.id,
      base: row.seq,
      updatedAt: now,
      data: { ...row.data, links },
    };
  }

  private plan(item: Habit, now: number) {
    return planHabit(
      item.schedules,
      [...(this.events.get(item.id)?.values() ?? [])],
      localDate(new Date(now))
    );
  }

  project(
    server: string,
    selection: Selection,
    current: Task | undefined,
    now: number
  ): Task | undefined {
    const item = this.habits.get(selection.habitId);
    if (!item || item.archived) return;
    const plan = this.plan(item, now);
    if (!plan) return;
    const due = { date: plan.date, time: null };
    const recurrence = { rule: plan.rule, fromCompletion: false };
    if (current) {
      if (!current.links?.some((link) => matches(link, server, item.id)))
        throw new Error("The task ID is already in use.");
      if (
        current.title === item.name &&
        current.due?.date === plan.date &&
        current.due.time === null &&
        current.recurrence?.rule === plan.rule &&
        !current.recurrence.fromCompletion &&
        current.completedAt === null
      )
        return current;
      return {
        ...updateTask(current, { title: item.name, due }, now),
        recurrence,
        completedAt: null,
      };
    }
    const task = createTask(
      { title: item.name, projectId: selection.projectId, due, recurrence, notes: "", order: now },
      selection.taskId,
      now
    );
    return { ...task, links: [{ app: "habits", server, id: item.id }] };
  }

  async mark(habitId: string, now: number): Promise<PushChange> {
    const item = this.habits.get(habitId);
    const today = localDate(new Date(now));
    if (!item || item.archived || this.plan(item, now)?.date !== today)
      throw new Error("This habit is not due today.");
    const perDay =
      [...item.schedules].reverse().find((entry) => entry.starts <= today)?.perDay ?? 0;
    for (let slot = 1; slot <= perDay; slot++) {
      const id = `occurrence-${await digest([item.id, today, slot])}`;
      const row = this.rows.get(`completions${id}`);
      if (row?.data || this.events.get(item.id)?.has(id)) continue;
      return {
        kind: "completions",
        id,
        base: row?.seq ?? null,
        updatedAt: now,
        data: { id, habitId, day: today, recordedAt: new Date(now).toISOString() },
      };
    }
    throw new Error("This habit is already complete today.");
  }
}
