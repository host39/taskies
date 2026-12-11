// Reminders (#7, `docs/reminders.md`): a timer asks the domain which alarms rang since the last
// check, and a `Notifier` shows them. The browser shows notifications while a Taskies tab is
// open; the Tauri apps show them from the app, with Complete and Snooze buttons on Linux.
//
// The last check and snoozes stay on this device (localStorage): a snooze on the laptop does
// not quiet the phone, and two devices both ring.

import {
  type Alarm,
  dueAlarms,
  nextAlarm,
  type ReminderOptions,
  type Snooze,
  snoozeTask,
  type Task,
} from "@taskies/wasm";
import { log } from "@web/logging";
import type { Sound } from "@web/reminders/siren";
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

/** The device's storage, or nothing where it is unavailable (Node, some private windows). */
export function local(): Memory | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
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
    case "snooze":
      return "Snoozed reminder";
  }
}

type Ringing = { count: number; last: number; alarm: Alarm };

export class Reminders {
  private timer: ReturnType<typeof setInterval> | undefined;
  private ringing = new Map<string, Ringing>();
  private openers = new Set<(taskId: string) => void>();
  private unlisten: (() => void) | undefined;

  constructor(
    private readonly workspace: Workspace,
    private readonly notifier: Notifier,
    private readonly clock: () => number = Date.now,
    private readonly memory: Memory | undefined = local(),
    private readonly sound: Sound | undefined = undefined
  ) {}

  /** Starts the timer. A first start rings nothing that was due before it. */
  start(): void {
    if (this.timer) return;
    if (!this.read(LAST)) this.write(LAST, localDateTime(new Date(this.clock())));
    this.unlisten = this.notifier.listen((taskId, action) => {
      this.handle(taskId, action).catch((error: unknown) =>
        log("warn", "web.reminders.action.failed", { action, error: String(error) })
      );
    });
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
    clearInterval(this.timer);
    this.timer = undefined;
    this.unlisten?.();
    this.unlisten = undefined;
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
    this.write(LAST, until);
    if (until <= after) return;
    const alarms = dueAlarms(this.tasks(), this.snoozes(), after, until, this.options());
    this.prune(until);
    for (const alarm of alarms) {
      this.ringing.set(alarm.taskId, { count: 0, last: 0, alarm });
    }
    for (const [taskId, ringing] of this.ringing) {
      await this.ring(taskId, ringing, now);
    }
  }

  private async ring(taskId: string, ringing: Ringing, now: number): Promise<void> {
    const task = this.workspace.task(taskId);
    const limit =
      ringing.alarm.mode === "once" ? 1 : ringing.alarm.mode === "fiveTimes" ? FIVE : Infinity;
    if (!task || task.completedAt !== null) {
      this.drop(taskId);
      return;
    }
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
  async handle(taskId: string, action: Action, at: number = this.clock()): Promise<void> {
    this.drop(taskId);
    const task = this.workspace.task(taskId);
    if (!task) return;
    if (action === "complete" && task.completedAt === null) {
      await this.workspace.toggleTask(taskId);
    } else if (action === "snooze") {
      this.snooze(taskId, SNOOZE_MINUTES, at);
    } else if (action === "open") {
      for (const opener of this.openers) opener(taskId);
    }
  }

  /** Snoozes a task on this device, from `at` (now unless given). */
  snooze(taskId: string, minutes: number, at: number = this.clock()): void {
    const now = localDateTime(new Date(at));
    const added = snoozeTask(taskId, now, minutes);
    const others = this.snoozes().filter((snooze) => snooze.taskId !== taskId);
    this.write(SNOOZES, JSON.stringify([...others, added]));
  }

  snoozes(): Snooze[] {
    try {
      const parsed: unknown = JSON.parse(this.read(SNOOZES) ?? "[]");
      return Array.isArray(parsed) ? (parsed as Snooze[]) : [];
    } catch {
      return [];
    }
  }

  /** Drops snoozes that rang and snoozes of tasks that are gone. */
  private prune(until: string): void {
    const kept = this.snoozes().filter(
      (snooze) => snooze.until > until && this.workspace.task(snooze.taskId)
    );
    this.write(SNOOZES, JSON.stringify(kept));
  }

  private tasks(): Task[] {
    return this.workspace.getState().tasks.filter((task) => (task.reminders?.length ?? 0) > 0);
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
