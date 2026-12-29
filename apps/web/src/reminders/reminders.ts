// Reminders (#7, `docs/reminders.md`): a timer asks the domain which alarms rang since the last
// check, and a `Notifier` shows them. The browser shows notifications while a Taskies tab is
// open; the Tauri apps show them from the app, with Complete and Snooze buttons on Linux.
//
// The last check and snoozes stay on this device (localStorage): a snooze on the laptop does
// not quiet the phone, and two devices both ring.

import {
  type Account,
  type Alarm,
  type Due,
  dueAlarms,
  nextAlarm,
  type ReminderOptions,
  type Snooze,
  snoozeTask,
  type Task,
} from "@taskies/wasm";
import { log } from "@web/logging";
import { calendarDelivery } from "@web/reminders/calendar";
import type { Sound } from "@web/reminders/siren";
import type { Sync } from "@web/sync/engine";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

/** What a person did with a notification. */
export type Action = "open" | "complete" | "snooze" | "dismiss";

/** How a notification asks to be shown. */
export type Ring = {
  task: Task;
  alarm: Alarm;
  /** The notification's text under the title ("Due 14:30", "Overdue"). */
  body: string;
  /** True for a ring mode that repeats: the notification stays until handled. */
  sticky: boolean;
};

export interface Notifier {
  /** Whether notifications can be shown now, and whether asking could change that. */
  permission(): Promise<NotificationPermission>;
  /** Asks the person to allow notifications. */
  request(): Promise<NotificationPermission>;
  show(ring: Ring): Promise<void>;
  /** Calls `handler` when a person acts on a notification. Returns an unsubscribe function. */
  listen(handler: (taskId: string, action: Action) => void): () => void;
}

/** How long Snooze waits, in minutes. */
export const SNOOZE_MINUTES = 15;

/** How often the timer checks. */
const TICK = 30_000;

/** A ring mode that repeats rings a task again after this long. */
const REPEAT = 60_000;

/** Rings of the five-times mode. */
const FIVE = 5;

const LAST = "taskies.reminders.last";
const SNOOZES = "taskies.reminders.snoozes";

/** Where the last check and snoozes are kept. */
export type Memory = Pick<Storage, "getItem" | "setItem">;

export type StoredSnooze = Snooze & {
  /** The absolute timer deadline while Android waits to hand it to AlarmManager. */
  deadline?: number;
  /** A recurring task keeps its ID when it advances. Older desktop snoozes have no date. */
  occurrence?: Due;
};

/** Floating task dates stay stable when Android rebases timers in another time zone. */
export function occurrence(due: Due): string {
  return due.time ? `${due.date}T${due.time}` : due.date;
}

/** Match floating dates before delivery, including a queued Android action or a restart. */
export function matchesSnooze(snooze: StoredSnooze, task: Task | undefined): boolean {
  const occurrence = snooze.occurrence;
  if (!occurrence) return true;
  return (
    task?.completedAt === null &&
    task.due !== null &&
    task.due.date === occurrence.date &&
    task.due.time === occurrence.time
  );
}

/** The device's storage, or nothing where it is unavailable (Node, some private windows). */
export function local(): Memory | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function storedSnoozes(memory: Memory | undefined): StoredSnooze[] {
  try {
    const parsed: unknown = JSON.parse(memory?.getItem(SNOOZES) ?? "[]");
    return Array.isArray(parsed) ? (parsed as StoredSnooze[]) : [];
  } catch {
    return [];
  }
}

/** Drops only the entries Android has reconciled; a newer action can have arrived meanwhile. */
export function forgetStoredSnoozes(memory: Memory | undefined, sent: StoredSnooze[]): void {
  if (!memory || !sent.length) return;
  const byTask = new Map(sent.map((snooze) => [snooze.taskId, snooze]));
  const current = storedSnoozes(memory);
  const kept = current.filter((snooze) => {
    const previous = byTask.get(snooze?.taskId);
    return (
      !previous ||
      previous.until !== snooze.until ||
      previous.deadline !== snooze.deadline ||
      previous.occurrence?.date !== snooze.occurrence?.date ||
      previous.occurrence?.time !== snooze.occurrence?.time
    );
  });
  if (kept.length === current.length) return;
  try {
    memory.setItem(SNOOZES, JSON.stringify(kept));
  } catch (error: unknown) {
    log("warn", "web.reminders.storage.failed", { error: String(error) });
  }
}

/** The notification text for an alarm. */
export function describe(alarm: Alarm, task: Task): string {
  const time = task.due?.time?.slice(0, 5);
  switch (alarm.reason.kind) {
    case "start":
      return "Starts now";
    case "due":
      return time ? `Due at ${time}` : "Due today";
    case "beforeDue":
      return time ? `Due at ${time}` : "Due soon";
    case "overdue":
      return "Overdue";
    case "dateTime":
      return "Scheduled reminder";
    case "snooze":
      return "Snoozed reminder";
  }
}

type Ringing = {
  count: number;
  last: number;
  alarm: Alarm;
  after: string;
  task: Task;
  options: ReminderOptions;
};

/** A repeat belongs to one occurrence, even when completing it keeps the task open. */
function stillDue(ringing: Ringing, task: Task, options: ReminderOptions): boolean {
  const { alarm, task: original } = ringing;
  if (task === original && options.time === ringing.options.time) return true;
  if (task.createdAt !== original.createdAt || !task.reminders?.length) return false;
  // Fired snoozes have already been pruned. Keep repeating only for the same dates.
  if (alarm.reason.kind === "snooze") {
    return (
      task.reminderMode === original.reminderMode &&
      task.due?.date === original.due?.date &&
      task.due?.time === original.due?.time &&
      task.start?.date === original.start?.date &&
      task.start?.time === original.start?.time
    );
  }
  const [current] = dueAlarms([task], [], ringing.after, alarm.at, options);
  return (
    current?.at === alarm.at &&
    current.mode === alarm.mode &&
    current.reason.kind === alarm.reason.kind
  );
}

export class Reminders {
  private checking = 0;
  private projection?: {
    source: ReturnType<Workspace["getState"]>;
    accounts: Account[];
    byId: Map<string, Task>;
  };
  private timer: ReturnType<typeof setInterval> | undefined;
  private ringing = new Map<string, Ringing>();
  private openers = new Set<(taskId: string) => void>();
  private unlisten: (() => void) | undefined;

  constructor(
    private readonly workspace: Workspace,
    private readonly notifier: Notifier,
    private readonly clock: () => number = Date.now,
    private readonly memory: Memory | undefined = local(),
    private readonly sound: Sound | undefined = undefined,
    private readonly sync?: Pick<Sync, "getState" | "subscribe">
  ) {}

  /** Starts the timer. A first start rings nothing that was due before it. */
  start(): void {
    if (this.timer) return;
    if (!this.read(LAST)) this.write(LAST, localDateTime(new Date(this.clock())));
    const stopActions = this.notifier.listen((taskId, action) => {
      this.handle(taskId, action).catch((error: unknown) =>
        log("warn", "web.reminders.action.failed", { action, error: String(error) })
      );
    });
    // A successful pull can change only the account. Revalidate ongoing sounds after
    // replaceAccount, without advancing LAST or replaying alarms from an earlier check.
    let previous = this.sync?.getState().accounts;
    const stopAccounts = this.sync?.subscribe(() => {
      const current = this.sync?.getState().accounts;
      if (current === previous) return;
      previous = current;
      this.projection = undefined;
      for (const [id, ringing] of this.ringing) this.active(id, ringing);
    });
    this.unlisten = () => {
      stopActions();
      stopAccounts?.();
    };
    this.timer = setInterval(() => {
      this.check().catch((error: unknown) =>
        log("warn", "web.reminders.check.failed", { error: String(error) })
      );
    }, TICK);
    this.check().catch((error: unknown) =>
      log("warn", "web.reminders.check.failed", { error: String(error) })
    );
  }

  stop(): void {
    this.checking += 1;
    this.projection = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.unlisten?.();
    this.unlisten = undefined;
    for (const taskId of this.ringing.keys()) this.drop(taskId);
  }

  /** Calls `opener` when a person opens a task from a notification. */
  onOpen(opener: (taskId: string) => void): () => void {
    this.openers.add(opener);
    return () => {
      this.openers.delete(opener);
    };
  }

  options(): ReminderOptions {
    const time = this.workspace.settings().reminderTime;
    return time ? { time } : {};
  }

  /** The next time any task rings, as a local `YYYY-MM-DDTHH:MM:SS`, or `null` this week. */
  next(): string | null {
    const now = localDateTime(new Date(this.clock()));
    return nextAlarm(this.tasks(), this.snoozes(), now, 7, this.options());
  }

  /** Rings what fell due since the last check, and repeats rings that are not handled. */
  async check(): Promise<void> {
    const now = this.clock();
    const until = localDateTime(new Date(now));
    const after = this.read(LAST) ?? until;
    if (until <= after) {
      this.write(LAST, until);
      return;
    }
    const check = ++this.checking;
    const calendar = this.sync?.getState().accounts.some((account) => account.kind === "caldav")
      ? await this.allowed()
      : false;
    if (check !== this.checking) return;
    this.write(LAST, until);
    const options = this.options();
    const alarms = dueAlarms(this.tasks(calendar), this.snoozes(), after, until, options);
    this.prune(until);
    for (const alarm of alarms) {
      const task = this.task(alarm.taskId, calendar);
      if (task) this.ringing.set(alarm.taskId, { count: 0, last: 0, alarm, after, task, options });
    }
    for (const [taskId, ringing] of this.ringing) {
      await this.ring(taskId, ringing, now, calendar);
    }
  }

  private active(taskId: string, ringing: Ringing, calendar = true): Task | undefined {
    // A dismissal, shutdown or newer alarm can overtake an asynchronous notification.
    if (this.ringing.get(taskId) !== ringing) return;
    const task = this.task(taskId, calendar);
    if (!task || task.completedAt !== null || !stillDue(ringing, task, this.options())) {
      this.drop(taskId);
      return;
    }
    return task;
  }

  private async ring(
    taskId: string,
    ringing: Ringing,
    now: number,
    calendar: boolean
  ): Promise<void> {
    const task = this.active(taskId, ringing, calendar);
    if (!task) return;
    const limit =
      ringing.alarm.mode === "once" ? 1 : ringing.alarm.mode === "fiveTimes" ? FIVE : Infinity;
    // The last ring of five keeps its sound for one more minute.
    if (ringing.count >= limit) {
      if (now - ringing.last >= REPEAT) this.drop(taskId);
      return;
    }
    if (ringing.count > 0 && now - ringing.last < REPEAT) return;
    ringing.count += 1;
    ringing.last = now;
    const loud = ringing.alarm.mode !== "once";
    await this.notifier.show({
      task,
      alarm: ringing.alarm,
      body: describe(ringing.alarm, task),
      sticky: loud,
    });
    // Browser permission or the source can change while the notification opens.
    if (loud && calendar && task !== this.workspace.task(taskId)) calendar = await this.allowed();
    if (!this.active(taskId, ringing, calendar)) return;
    if (loud) this.sound?.start(taskId);
    else this.drop(taskId);
  }

  /** Stops ringing a task. */
  private drop(taskId: string): void {
    this.ringing.delete(taskId);
    this.sound?.stop(taskId);
  }

  /**
   * Acts on a notification: every action stops a repeating ring. `at` is when the person acted,
   * for actions that waited in a queue (Android alarms).
   */
  async handle(
    taskId: string,
    action: Action,
    at: number = this.clock(),
    keepDeadline = false,
    queuedOccurrence?: string
  ): Promise<void> {
    this.drop(taskId);
    const task = this.workspace.task(taskId);
    if (!task) return;
    if (action === "complete" && task.completedAt === null) {
      await this.workspace.toggleTask(taskId);
    } else if (action === "snooze") {
      this.snooze(taskId, SNOOZE_MINUTES, at, keepDeadline, queuedOccurrence);
    } else if (action === "open") {
      for (const opener of this.openers) opener(taskId);
    }
  }

  /** Snoozes a task on this device, from `at` (now unless given). */
  snooze(
    taskId: string,
    minutes: number,
    at: number = this.clock(),
    keepDeadline = false,
    queuedOccurrence?: string
  ): void {
    const now = localDateTime(new Date(at));
    const snooze: StoredSnooze = { ...snoozeTask(taskId, now, minutes) };
    const others = this.snoozes().filter((snooze) => snooze.taskId !== taskId);
    if (keepDeadline) snooze.deadline = at + minutes * 60_000;
    // Legacy Android actions have no occurrence. Never infer one from a later sync.
    if (!keepDeadline || queuedOccurrence) {
      const task = this.workspace.task(taskId);
      const due = task?.recurrence ? task.due : null;
      if (queuedOccurrence && (!due || occurrence(due) !== queuedOccurrence)) return;
      if (due) snooze.occurrence = due;
    }
    this.write(SNOOZES, JSON.stringify([...others, snooze]));
  }

  snoozes(): StoredSnooze[] {
    return storedSnoozes(this.memory).filter(
      (snooze) => !snooze?.occurrence || matchesSnooze(snooze, this.workspace.task(snooze.taskId))
    );
  }

  /** Drops snoozes that rang and snoozes of tasks or occurrences that are gone. */
  private prune(until: string): void {
    const kept = this.snoozes().filter(
      (snooze) => snooze.until > until && this.workspace.task(snooze.taskId)
    );
    this.write(SNOOZES, JSON.stringify(kept));
  }

  private async allowed(): Promise<boolean> {
    try {
      return (await this.notifier.permission()) === "granted";
    } catch {
      // Unavailable platform permissions must not suppress existing private reminders.
      return false;
    }
  }

  private projected(): Map<string, Task> | undefined {
    const accounts = this.sync?.getState().accounts;
    if (!accounts?.some((account) => account.kind === "caldav")) return;
    const source = this.workspace.getState();
    if (this.projection?.accounts !== accounts || this.projection.source !== source) {
      const projected = calendarDelivery(source.tasks, source.projects, accounts);
      this.projection = {
        source,
        accounts,
        byId: new Map(projected.map((task) => [task.id, task])),
      };
    }
    return this.projection.byId;
  }

  private task(id: string, calendar: boolean): Task | undefined {
    return (calendar ? this.projected()?.get(id) : undefined) ?? this.workspace.task(id);
  }

  private tasks(calendar = true): Task[] {
    const projected = calendar ? this.projected() : undefined;
    const tasks = projected ? Array.from(projected.values()) : this.workspace.getState().tasks;
    return tasks.filter((task) => task.reminders?.length);
  }

  private read(key: string): string | undefined {
    return this.memory?.getItem(key) ?? undefined;
  }

  private write(key: string, value: string): void {
    try {
      this.memory?.setItem(key, value);
    } catch (error) {
      log("warn", "web.reminders.storage.failed", { error: String(error) });
    }
  }
}
