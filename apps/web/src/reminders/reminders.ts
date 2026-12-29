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
  type SnoozeChoice,
  snoozeTask,
  type Task,
} from "@taskies/wasm";
import { log } from "@web/logging";
import { calendarDelivery } from "@web/reminders/calendar";
import type { DesktopSnoozes } from "@web/reminders/desktop";
import { isQuiet, quietEnd, reminderOptions } from "@web/reminders/options";
import type { Sound } from "@web/reminders/siren";
import { snoozeDeadline } from "@web/reminders/snooze-options";
import type { StoredSnooze } from "@web/store/types";
import type { Sync } from "@web/sync/engine";
import { dueDateTime, localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

/** What a person did with a notification. */
export type Action = "open" | "complete" | "snooze" | "snooze-options" | "dismiss";

/** The chooser stays tied to the occurrence shown by the notification. */
export type SnoozeRequest = { taskId: string; occurrence?: string | null; notificationId?: string };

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
  listen(
    handler: (
      taskId: string,
      action: Action,
      occurrence?: string | null,
      notificationId?: string
    ) => void
  ): () => void;
  acknowledgeSnooze?(notificationId: string): Promise<void>;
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
  if (occurrence === undefined) return true;
  if (task?.completedAt !== null) return false;
  if (occurrence === null) return task.recurrence === null;
  return (
    task.recurrence !== null &&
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
      (previous.occurrence === null) !== (snooze.occurrence === null) ||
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
    case "interval":
      return "Repeating reminder";
    case "snooze":
      return "Snoozed reminder";
  }
}

type AbsoluteSnooze = StoredSnooze & { deadline: number };

function hasDeadline(snooze: StoredSnooze): snooze is AbsoluteSnooze {
  return Number.isSafeInteger(snooze.deadline);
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
  if (
    task === original &&
    options.time === ringing.options.time &&
    options.quietHours?.start === ringing.options.quietHours?.start &&
    options.quietHours?.end === ringing.options.quietHours?.end
  )
    return true;
  if (task.createdAt !== original.createdAt || !task.reminders?.length) return false;
  const { reason } = alarm;
  if (reason.kind === "interval") {
    return (
      task.reminderMode === original.reminderMode &&
      task.reminders.some(
        (reminder) =>
          reminder.kind === "interval" &&
          reminder.at === reason.at &&
          reminder.minutes === reason.minutes
      )
    );
  }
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
  private pendingSnoozes = new Map<string, AbsoluteSnooze>();
  private openers = new Set<(taskId: string) => void>();
  private snoozeListeners = new Set<(request: SnoozeRequest) => void>();
  private snoozeRequest?: SnoozeRequest;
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
    const stopActions = this.notifier.listen((taskId, action, occurrence, notificationId) => {
      this.handle(taskId, action, undefined, false, occurrence, notificationId).catch(
        (error: unknown) =>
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

  onSnoozeOptions(listener: (request: SnoozeRequest) => void): () => void {
    this.snoozeListeners.add(listener);
    if (this.snoozeRequest) {
      listener(this.snoozeRequest);
      this.snoozeRequest = undefined;
    }
    return () => {
      this.snoozeListeners.delete(listener);
    };
  }

  private requestSnoozeOptions(request: SnoozeRequest): void {
    if (!this.snoozeTaskFor(request)) return;
    if (!this.snoozeListeners.size) this.snoozeRequest = request;
    for (const listener of this.snoozeListeners) listener(request);
  }

  private resolveSnooze(choice: SnoozeChoice, now: number): number | undefined {
    return snoozeDeadline(choice, now, this.options().time ?? "09:00:00");
  }

  private snoozeTaskFor(request: SnoozeRequest): Task | undefined {
    const task = this.workspace.task(request.taskId);
    if (!task?.reminders?.length || task.completedAt !== null) return;
    const due = task.recurrence ? task.due : null;
    if (due ? occurrence(due) === request.occurrence : !task.recurrence && !request.occurrence) {
      return task;
    }
  }

  /** Store the chosen instant before acknowledging the notification. */
  async chooseSnooze(request: SnoozeRequest, choice: SnoozeChoice): Promise<void> {
    const task = this.snoozeTaskFor(request);
    if (!this.desktopSnoozes || !task) throw new Error("This reminder is no longer available.");
    const now = this.clock();
    const deadline = this.resolveSnooze(choice, now);
    if (deadline === undefined) throw new Error("Choose a local time in the future.");

    const snooze: StoredSnooze = {
      taskId: task.id,
      until: localDateTime(new Date(deadline)),
      deadline,
      occurrence: task.recurrence ? task.due : null,
    };
    const earlier = this.pendingSnoozes.get(task.id);
    let accepted = false;
    await this.desktopSnoozes.update((stored) => {
      if (!this.snoozeTaskFor(request)) return stored;
      accepted = true;
      return [...stored.filter(({ taskId }) => taskId !== task.id), snooze];
    });
    if (!accepted || !this.snoozeTaskFor(request)) {
      throw new Error("This reminder changed before it could be snoozed.");
    }
    if (this.pendingSnoozes.get(task.id) === earlier) this.pendingSnoozes.delete(task.id);
    this.drop(task.id);
    if (request.notificationId) {
      await this.notifier
        .acknowledgeSnooze?.(request.notificationId)
        .catch((error: unknown) =>
          log("warn", "web.reminders.snooze.acknowledgement.failed", { error: String(error) })
        );
    }
  }

  options(): ReminderOptions {
    return reminderOptions(this.workspace.settings());
  }

  /** The next time any task rings, as a local `YYYY-MM-DDTHH:MM:SS`, or `null` this week. */
  next(): string | null {
    const timestamp = this.clock();
    const now = localDateTime(new Date(timestamp));
    const options = this.options();
    const snoozes = this.snoozes();
    const absolute = this.desktopSnoozes ? snoozes.filter(hasDeadline) : [];
    const hidden = new Set(absolute.map(({ taskId }) => taskId));
    const next = nextAlarm(
      this.tasks().filter(({ id }) => !hidden.has(id)),
      snoozes,
      now,
      7,
      options
    );
    const currentQuietEnd = quietEnd(timestamp, options) ?? timestamp;
    const horizon = timestamp + 7 * 86_400_000;
    let instant = Infinity;
    for (const { deadline } of absolute) {
      const delivery = Math.max(quietEnd(deadline, options) ?? deadline, currentQuietEnd);
      if (timestamp < delivery && delivery <= horizon) instant = Math.min(instant, delivery);
    }
    return instant < (next ? Date.parse(next) : Infinity) ? localDateTime(new Date(instant)) : next;
  }

  /** Rings what fell due since the last check, and repeats rings that are not handled. */
  async check(): Promise<void> {
    if (this.waitThroughQuietHours()) return;
    const checking = this.checking;
    if (this.desktopSnoozes) await this.retryDesktopSnoozes(this.desktopSnoozes);
    if (checking !== this.checking) return;
    const now = this.clock();
    const until = localDateTime(new Date(now));
    const after = this.read(LAST) ?? until;
    const check = ++this.checking;
    if (this.waitThroughQuietHours(now)) return;
    // The local cursor stays at its first occurrence through a repeated hour. A saved
    // instant can still fall due during the second occurrence.
    const repeated = until <= after && this.isRepeatedLocalHour(now, until);
    const absoluteDue = this.desktopSnoozes
      ?.read()
      .some((snooze) => hasDeadline(snooze) && snooze.deadline <= now && this.activeSnooze(snooze));
    if (until <= after && !absoluteDue) {
      if (!repeated) this.write(LAST, until);
      return;
    }
    const calendar = this.sync?.getState().accounts.some((account) => account.kind === "caldav")
      ? await this.allowed()
      : false;
    if (check !== this.checking || this.waitThroughQuietHours()) return;
    if (!repeated) this.write(LAST, until);
    const options = this.options();
    const alarms = this.scheduledAlarms(after, until, now, calendar, options);
    this.prune(until, now);
    this.queueAlarms(alarms, after, calendar, options);
    for (const [taskId, ringing] of this.ringing) {
      await this.ring(taskId, ringing, now, calendar);
    }
  }

  private scheduledAlarms(
    after: string,
    until: string,
    now: number,
    calendar: boolean,
    options: ReminderOptions
  ): Alarm[] {
    // During a clock transition the resolved window may differ from its civil times.
    // The device check above has already established whether this check can deliver.
    const timing = quietUntil(until, options) === null ? options : { time: options.time };
    const snoozes = this.snoozes();
    const absolute = this.desktopSnoozes ? snoozes.filter(hasDeadline) : [];
    const absoluteIds = new Set(absolute.map(({ taskId }) => taskId));
    const tasks = this.tasks(calendar).filter(({ id }) => !absoluteIds.has(id));
    const alarms = dueAlarms(tasks, snoozes, after, until, timing);
    this.includeAbsoluteSnoozes(alarms, absolute, now, calendar, options);
    return alarms;
  }

  private queueAlarms(
    alarms: Alarm[],
    after: string,
    calendar: boolean,
    options: ReminderOptions
  ): void {
    for (const alarm of alarms) {
      const taskId = alarm.taskId;
      const task = this.task(taskId, calendar);
      if (!task) continue;
      const ringing = this.ringing.get(taskId);
      // A new interval tick must not restart a five-times or continuous ring.
      if (
        alarm.reason.kind === "interval" &&
        ringing?.alarm.mode !== "once" &&
        ringing &&
        stillDue(ringing, task, options)
      )
        continue;
      this.ringing.set(taskId, { count: 0, last: 0, alarm, after, task, options });
    }
  }

  private async retryDesktopSnoozes(desktop: DesktopSnoozes): Promise<void> {
    await desktop.load();
    if (this.waitThroughQuietHours()) return;
    await this.savePendingSnoozes().catch((error: unknown) =>
      log("warn", "web.reminders.snooze.retry.failed", { error: String(error) })
    );
  }

  private isRepeatedLocalHour(now: number, local: string): boolean {
    return Date.parse(local) < Math.floor(now / 1_000) * 1_000;
  }

  private includeAbsoluteSnoozes(
    alarms: Alarm[],
    absolute: AbsoluteSnooze[],
    now: number,
    calendar: boolean,
    options: ReminderOptions
  ): void {
    for (const snooze of absolute) {
      const { taskId, deadline } = snooze;
      if (deadline > now) continue;
      const task = this.task(taskId, calendar);
      if (!task?.reminders?.length || !matchesSnooze(snooze, task)) continue;
      const at = localDateTime(new Date(quietEnd(deadline, options) ?? deadline));
      const prior = this.ringing.get(taskId)?.alarm;
      if (prior?.reason.kind === "snooze" && prior.at === at) continue;
      alarms.push({ taskId, at, reason: { kind: "snooze" }, mode: task.reminderMode ?? "once" });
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
    queuedOccurrence?: string | null,
    notificationId?: string
  ): Promise<void> {
    if (action === "snooze-options") {
      this.requestSnoozeOptions({ taskId, occurrence: queuedOccurrence, notificationId });
      return;
    }
    if (action === "complete") {
      const currentRing = this.ringing.get(taskId);
      const completed = await this.workspace.completeReminder(
        taskId,
        queuedOccurrence ?? undefined
      );
      if (completed && this.ringing.get(taskId) === currentRing) this.drop(taskId);
      return;
    }
    if (action === "snooze" && this.desktopSnoozes) {
      await this.snoozeDesktop(taskId, at, queuedOccurrence);
      return;
    }
    const task = this.workspace.task(taskId);
    this.drop(taskId);
    if (!task) return;
    if (action === "snooze") {
      this.snooze(taskId, SNOOZE_MINUTES, at, keepDeadline, queuedOccurrence);
    } else if (action === "open") {
      for (const opener of this.openers) opener(taskId);
    }
  }

  private async snoozeDesktop(
    taskId: string,
    at: number,
    occurrence?: string | null
  ): Promise<void> {
    const task = this.workspace.task(taskId);
    if (!task || task.completedAt !== null) return;
    const snooze = this.makeSnooze(taskId, SNOOZE_MINUTES, at, false, occurrence);
    const deadline = this.resolveSnooze({ kind: "fifteenMinutes" }, at);
    if (!snooze || deadline === undefined) return;
    const until = localDateTime(new Date(deadline));
    this.pendingSnoozes.set(taskId, { ...snooze, until, deadline });
    await this.savePendingSnoozes();
  }

  /** Snoozes from `at` in the browser or Android’s existing local storage. */
  private snooze(
    taskId: string,
    minutes: number,
    at: number = this.clock(),
    keepDeadline = false,
    queuedOccurrence?: string | null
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
    queuedOccurrence?: string | null
  ): StoredSnooze | undefined {
    const now = localDateTime(new Date(at));
    const snooze: StoredSnooze = { ...snoozeTask(taskId, now, minutes) };
    if (keepDeadline) snooze.deadline = at + minutes * 60_000;
    // Legacy Android actions have no occurrence. Never infer one from a later sync.
    if (!keepDeadline || queuedOccurrence !== undefined) {
      const task = this.workspace.task(taskId);
      const due = task?.recurrence ? task.due : null;
      const currentOccurrence = due ? occurrence(due) : null;
      if (queuedOccurrence !== undefined && queuedOccurrence !== currentOccurrence) return;
      snooze.occurrence = due;
    }
    return snooze;
  }

  private activeSnooze(snooze: StoredSnooze): boolean {
    const task = this.workspace.task(snooze.taskId);
    return task?.completedAt === null && matchesSnooze(snooze, task);
  }

  private async savePendingSnoozes(): Promise<void> {
    const pending = new Map(this.pendingSnoozes);
    if (!this.desktopSnoozes || !pending.size) return;
    const accepted = new Map<string, AbsoluteSnooze>();
    await this.desktopSnoozes.update((stored) => {
      for (const [taskId, snooze] of pending) {
        if (this.pendingSnoozes.get(taskId) === snooze && this.activeSnooze(snooze)) {
          accepted.set(taskId, snooze);
        }
      }
      if (!accepted.size) return stored;
      return [...stored.filter(({ taskId }) => !accepted.has(taskId)), ...accepted.values()];
    });
    for (const [taskId, snooze] of pending) {
      if (this.pendingSnoozes.get(taskId) !== snooze) continue;
      this.pendingSnoozes.delete(taskId);
      if (accepted.has(taskId) && this.activeSnooze(snooze)) this.drop(taskId);
    }
  }

  snoozes(): StoredSnooze[] {
    if (this.desktopSnoozes) {
      return this.desktopSnoozes.read().filter((snooze) => this.activeSnooze(snooze));
    }
    return storedSnoozes(this.memory).filter(
      (snooze) => snooze && matchesSnooze(snooze, this.workspace.task(snooze.taskId))
    );
  }

  /** Drops snoozes that rang and snoozes of tasks or occurrences that are gone. */
  private prune(until: string, now: number): void {
    if (this.desktopSnoozes) {
      this.desktopSnoozes
        .update((stored) => {
          const kept = stored.filter(
            (snooze) =>
              (hasDeadline(snooze) ? snooze.deadline > now : snooze.until > until) &&
              this.activeSnooze(snooze)
          );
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
