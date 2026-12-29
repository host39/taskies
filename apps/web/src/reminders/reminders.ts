// Reminders (#7, `docs/reminders.md`): a timer asks the domain which alarms rang since the last
// check, and a `Notifier` shows them. The browser shows notifications while a Taskies tab is
// open; the Tauri apps show them from the app, with Complete and Snooze buttons on Linux.
//
// The last check and snoozes stay on this device. Desktop stores snoozes in SQLite before
// acknowledging them. Browsers and mobile retain their existing storage.

import {
  type Account,
  type Alarm,
  dueAlarms,
  nextAlarm,
  quietUntil,
  type ReminderOptions,
  snoozeTask,
  type Task,
} from "@taskies/wasm";
import { log } from "@web/logging";
import { calendarDelivery } from "@web/reminders/calendar";
import type { DesktopSnoozes } from "@web/reminders/desktop";
import { isQuiet, reminderOptions } from "@web/reminders/options";
import type { Sound } from "@web/reminders/siren";
import type { StoredSnooze } from "@web/store/types";
import type { Sync } from "@web/sync/engine";
import { dueDateTime, localDateTime } from "@web/views/dates";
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
  listen(handler: (taskId: string, action: Action, occurrence?: string) => void): () => void;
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

export type { StoredSnooze } from "@web/store/types";

/** Floating task dates stay stable when Android rebases timers in another time zone. */
export const occurrence = dueDateTime;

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

type PendingSnooze = { snooze: StoredSnooze; pressed: string };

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
  if (
    task === original &&
    options.time === ringing.options.time &&
    options.quietHours?.start === ringing.options.quietHours?.start &&
    options.quietHours?.end === ringing.options.quietHours?.end
  )
    return true;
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
  private pendingSnoozes = new Map<string, PendingSnooze>();
  private openers = new Set<(taskId: string) => void>();
  private unlisten: (() => void) | undefined;

  constructor(
    private readonly workspace: Workspace,
    private readonly notifier: Notifier,
    private readonly clock: () => number = Date.now,
    private readonly memory: Memory | undefined = local(),
    private readonly sound: Sound | undefined = undefined,
    private readonly sync?: Pick<Sync, "getState" | "subscribe">,
    private readonly desktopSnoozes?: DesktopSnoozes
  ) {}

  /** Starts the timer. A first start rings nothing that was due before it. */
  start(): void {
    if (this.timer) return;
    if (!this.read(LAST)) this.write(LAST, localDateTime(new Date(this.clock())));
    const stopActions = this.notifier.listen((taskId, action, occurrence) => {
      this.handle(taskId, action, undefined, false, occurrence).catch((error: unknown) =>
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
    return reminderOptions(this.workspace.settings());
  }

  /** The next time any task rings, as a local `YYYY-MM-DDTHH:MM:SS`, or `null` this week. */
  next(): string | null {
    const now = localDateTime(new Date(this.clock()));
    return nextAlarm(this.tasks(), this.snoozes(), now, 7, this.options());
  }

  /** Rings what fell due since the last check, and repeats rings that are not handled. */
  async check(): Promise<void> {
    if (this.waitThroughQuietHours()) return;
    const checking = this.checking;
    const retried = this.desktopSnoozes ? await this.retryDesktopSnoozes(this.desktopSnoozes) : [];
    if (checking !== this.checking) return;
    const now = this.clock();
    const until = localDateTime(new Date(now));
    const after = this.read(LAST) ?? until;
    const check = ++this.checking;
    if (this.waitThroughQuietHours(now)) return;
    if (until <= after && !retried.length) {
      // A repeated local hour maps to its first occurrence. Keep the prior cursor until the
      // clock catches up, so alarms delivered after quiet hours don't ring again in the fold.
      if (!this.isRepeatedQuietHour(now, until)) this.write(LAST, until);
      return;
    }
    const calendar = this.sync?.getState().accounts.some((account) => account.kind === "caldav")
      ? await this.allowed()
      : false;
    if (check !== this.checking || this.waitThroughQuietHours()) return;
    this.write(LAST, until);
    const options = this.options();
    // During a clock transition the resolved window may differ from its civil times.
    // The device check above has already established whether this check can deliver.
    const timing = quietUntil(until, options) === null ? options : { time: options.time };
    const alarms = dueAlarms(this.tasks(calendar), this.snoozes(), after, until, timing);
    this.includeExpiredRetries(alarms, retried, after, until, calendar, timing);
    this.prune(until);
    this.queueAlarms(alarms, after, calendar, options);
    for (const [taskId, ringing] of this.ringing) {
      await this.ring(taskId, ringing, now, calendar);
    }
  }

  private queueAlarms(
    alarms: Alarm[],
    after: string,
    calendar: boolean,
    options: ReminderOptions
  ): void {
    for (const alarm of alarms) {
      const task = this.task(alarm.taskId, calendar);
      if (task) this.ringing.set(alarm.taskId, { count: 0, last: 0, alarm, after, task, options });
    }
  }

  private async retryDesktopSnoozes(desktop: DesktopSnoozes): Promise<PendingSnooze[]> {
    await desktop.load();
    if (this.waitThroughQuietHours()) return [];
    return this.savePendingSnoozes().catch((error: unknown) => {
      log("warn", "web.reminders.snooze.retry.failed", { error: String(error) });
      return [];
    });
  }

  private isRepeatedQuietHour(now: number, local: string): boolean {
    return (
      Boolean(this.options().quietHours) && Date.parse(local) < Math.floor(now / 1_000) * 1_000
    );
  }

  /** A retry can commit after its deadline. Ring only that task from the missed window. */
  private includeExpiredRetries(
    alarms: Alarm[],
    retried: PendingSnooze[],
    after: string,
    until: string,
    calendar: boolean,
    timing: ReminderOptions
  ): void {
    for (const { snooze, pressed } of retried) {
      if (snooze.until > after || snooze.until > until || !this.activeSnooze(snooze)) continue;
      const task = this.task(snooze.taskId, calendar);
      if (!task?.reminders?.length) continue;
      const [alarm] = dueAlarms([task], [snooze], pressed, until, timing);
      if (alarm && !alarms.some(({ taskId }) => taskId === task.id)) alarms.push(alarm);
    }
  }

  /** Keep deferred alarms and snoozes pending while the device is quiet. */
  private waitThroughQuietHours(now = this.clock()): boolean {
    if (!isQuiet(now, this.options())) return false;
    for (const taskId of this.ringing.keys()) this.sound?.stop(taskId);
    return true;
  }

  private active(taskId: string, ringing: Ringing, calendar = true): Task | undefined {
    // A dismissal, shutdown or newer alarm can overtake an asynchronous notification.
    if (this.ringing.get(taskId) !== ringing) return;
    const task = this.task(taskId, calendar);
    const options = this.options();
    if (!task || task.completedAt !== null || !stillDue(ringing, task, options)) {
      this.drop(taskId);
      return;
    }
    if (isQuiet(this.clock(), options)) {
      this.sound?.stop(taskId);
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
    if (action === "complete") {
      const currentRing = this.ringing.get(taskId);
      const completed = await this.workspace.completeReminder(taskId, queuedOccurrence);
      if (completed && this.ringing.get(taskId) === currentRing) this.drop(taskId);
      return;
    }
    const task = this.workspace.task(taskId);
    if (action === "snooze" && this.desktopSnoozes) {
      if (!task || task.completedAt !== null) return;
      const snooze = this.makeSnooze(taskId, SNOOZE_MINUTES, at, false, queuedOccurrence);
      if (!snooze) return;
      this.pendingSnoozes.set(taskId, { snooze, pressed: localDateTime(new Date(at)) });
      await this.savePendingSnoozes();
      return;
    }
    this.drop(taskId);
    if (!task) return;
    if (action === "snooze") {
      this.snooze(taskId, SNOOZE_MINUTES, at, keepDeadline, queuedOccurrence);
    } else if (action === "open") {
      for (const opener of this.openers) opener(taskId);
    }
  }

  /** Snoozes from `at` in the browser or Android’s existing local storage. */
  private snooze(
    taskId: string,
    minutes: number,
    at: number = this.clock(),
    keepDeadline = false,
    queuedOccurrence?: string
  ): void {
    const snooze = this.makeSnooze(taskId, minutes, at, keepDeadline, queuedOccurrence);
    if (!snooze) return;
    const others = this.snoozes().filter((snooze) => snooze.taskId !== taskId);
    this.write(SNOOZES, JSON.stringify([...others, snooze]));
  }

  private makeSnooze(
    taskId: string,
    minutes: number,
    at: number,
    keepDeadline: boolean,
    queuedOccurrence?: string
  ): StoredSnooze | undefined {
    const now = localDateTime(new Date(at));
    const snooze: StoredSnooze = { ...snoozeTask(taskId, now, minutes) };
    if (keepDeadline) snooze.deadline = at + minutes * 60_000;
    // Legacy Android actions have no occurrence. Never infer one from a later sync.
    if (!keepDeadline || queuedOccurrence) {
      const task = this.workspace.task(taskId);
      const due = task?.recurrence ? task.due : null;
      if (queuedOccurrence && (!due || occurrence(due) !== queuedOccurrence)) return;
      if (due) snooze.occurrence = due;
    }
    return snooze;
  }

  private activeSnooze(snooze: StoredSnooze): boolean {
    const task = this.workspace.task(snooze.taskId);
    return task?.completedAt === null && matchesSnooze(snooze, task);
  }

  private async savePendingSnoozes(): Promise<PendingSnooze[]> {
    const pending = new Map(this.pendingSnoozes);
    if (!this.desktopSnoozes || !pending.size) return [];
    const accepted: PendingSnooze[] = [];
    await this.desktopSnoozes.update((stored) => {
      for (const [taskId, action] of pending) {
        if (this.pendingSnoozes.get(taskId) === action && this.activeSnooze(action.snooze)) {
          accepted.push(action);
        }
      }
      if (!accepted.length) return stored;
      const replaced = new Set(accepted.map(({ snooze }) => snooze.taskId));
      return [
        ...stored.filter((snooze) => !replaced.has(snooze.taskId)),
        ...accepted.map(({ snooze }) => snooze),
      ];
    });
    const valid = accepted.filter(({ snooze }) => this.activeSnooze(snooze));
    for (const [taskId, action] of pending) {
      if (this.pendingSnoozes.get(taskId) !== action) continue;
      this.pendingSnoozes.delete(taskId);
      if (valid.includes(action)) this.drop(taskId);
    }
    return valid;
  }

  snoozes(): StoredSnooze[] {
    if (this.desktopSnoozes) {
      return this.desktopSnoozes.read().filter((snooze) => this.activeSnooze(snooze));
    }
    return storedSnoozes(this.memory).filter(
      (snooze) => !snooze?.occurrence || matchesSnooze(snooze, this.workspace.task(snooze.taskId))
    );
  }

  /** Drops snoozes that rang and snoozes of tasks or occurrences that are gone. */
  private prune(until: string): void {
    if (this.desktopSnoozes) {
      this.desktopSnoozes
        .update((stored) => {
          const kept = stored.filter((snooze) => snooze.until > until && this.activeSnooze(snooze));
          return kept.length === stored.length ? stored : kept;
        })
        .catch((error: unknown) =>
          log("warn", "web.reminders.storage.failed", { error: String(error) })
        );
      return;
    }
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
