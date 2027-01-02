// Reminders on Android (`docs/reminders.md`): the app does not run in the background on a phone,
// so it hands the system the alarms of the coming week ahead of time, and hands them again
// whenever tasks change or the app comes back to the front.
//
// The app's `alarms` plugin (`apps/apk/gen/android/.../Alarms.kt`) rings
// them as exact alarms, also in Doze. "Ring five times" and "Ring until dismissed" ring like an
// alarm clock, with a looping sound and a lock screen alarm, until the person acts; what they
// pressed waits in a queue that the app takes here.

import { type Alarm, type ReminderOptions, type Task, upcomingAlarms } from "@taskies/wasm";
import type * as NotificationPlugin from "@tauri-apps/plugin-notification";
import { storedActions } from "@web/background/actions";
import { log } from "@web/logging";
import { isAndroid } from "@web/native";
import { androidSummary } from "@web/reminders/daily";
import { summaryTime } from "@web/reminders/options";
import {
  type Action,
  describe,
  forgetStoredSnoozes,
  local,
  type Memory,
  matchesSnooze,
  type Notifier,
  occurrence,
  type Reminders,
  type Ring,
  SNOOZE_MINUTES,
  type StoredSnooze,
  storedSnoozes,
} from "@web/reminders/reminders";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

type Plugin = typeof NotificationPlugin;

/** The channel reminders ring on */
const CHANNEL = "reminders";

/** The action type that carries Complete and Snooze. */
const ACTIONS = "reminder";

/** How far ahead the app schedules, in days, and how many at most. */
const DAYS = 7;
const LIMIT = 50;

/** Waits this long after a change before scheduling again, so typing does not reschedule. */
const SETTLE_MS = 2_000;

/** One alarm as the Android `alarms` plugin takes it. */
export type Scheduled = {
  id: number;
  taskId: string;
  title: string;
  body: string;
  /** Epoch milliseconds. */
  at: number;
  mode: Alarm["mode"];
  snoozed?: boolean;
  occurrence?: string;
};

/** An action pressed on an Android alarm, waiting for the app. */
export type Queued = {
  id?: string;
  taskId: string;
  action: Action;
  at: number;
  occurrence?: string;
};

/** An Android reminder’s current system access. */
export type Access = {
  fullScreen: boolean;
  exact: boolean;
  backgroundRestricted?: boolean;
  notificationChannels?: boolean;
};

export type AlarmPermission = "fullScreen" | "exact";

/** Set once the app has asked for notifications, so a refusal reads as `denied`. */
const ASKED = "taskies.reminders.asked";

/** Fired on `window` when the person allows notifications, so the coming week is scheduled. */
export const GRANTED = "taskies:notifications-granted";

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(`plugin:alarms|${command}`, args);
}

/** Whether Android lets alarms take over the lock screen and ring to the minute. */
export async function alarmAccess(): Promise<Access | null> {
  if (!isAndroid()) return null;
  try {
    return await call<Access>("access");
  } catch (error) {
    log("warn", "web.reminders.access.failed", { error: String(error) });
    return null;
  }
}

/** Opens the Android setting that grants `kind`. */
export async function openAlarmSettings(kind: AlarmPermission | "background"): Promise<void> {
  await call("settings", { kind });
}

/** Opens the system page where the person turns Taskies' notifications back on. */
export async function openNotificationSettings(): Promise<void> {
  await call("settings", { kind: "notifications" });
}

type NotificationChannel = "reminders" | "alarms" | "dailySummary";

/** Opens the Android controls for a single notification type. */
export async function openNotificationChannel(channel: NotificationChannel): Promise<void> {
  await call("settings", { kind: "notificationChannel", channel });
}

/** The alarms for the Android plugin. */
export function toScheduled(alarms: Alarm[], tasks: Map<string, Task>): Scheduled[] {
  return alarms.flatMap((alarm) => {
    const task = tasks.get(alarm.taskId);
    if (!task) return [];
    const ring = scheduled(alarm, task);
    if (task.recurrence && task.due) ring.occurrence = occurrence(task.due);
    return [ring];
  });
}

function scheduled(alarm: Alarm, task: Task): Scheduled {
  return {
    id: alarmId(alarm),
    taskId: task.id,
    title: task.title,
    body: describe(alarm, task),
    at: wallClock(alarm.at).getTime(),
    mode: alarm.mode,
  };
}

/** Projects the snoozes that may still need a native timer. Native timers take precedence. */
export function toScheduledSnoozes(
  snoozes: StoredSnooze[],
  tasks: Map<string, Task>,
  now: number
): Scheduled[] {
  return snoozes.flatMap((snooze) => {
    const task = tasks.get(snooze?.taskId);
    if (!task || typeof snooze.until !== "string" || !matchesSnooze(snooze, task)) return [];
    const at = snooze.deadline;
    if (at === undefined || !Number.isSafeInteger(at) || at <= now || at > now + DAYS * 86_400_000)
      return [];
    const alarm: Alarm = {
      taskId: task.id,
      at: snooze.until,
      mode: task.reminderMode ?? "once",
      reason: { kind: "snooze" },
    };
    const retry = scheduled(alarm, task);
    if (snooze.occurrence) retry.occurrence = occurrence(snooze.occurrence);
    return [{ ...retry, at, snoozed: true }];
  });
}

/** Interval rules are armed separately, so a dense cadence cannot starve task alarms. */
function toIntervals(tasks: Task[]) {
  return tasks.flatMap((task) =>
    (task.reminders ?? []).flatMap((reminder) => {
      if (reminder.kind !== "interval") return [];
      return [
        {
          taskId: task.id,
          occurrence: task.recurrence && task.due ? occurrence(task.due) : undefined,
          at: reminder.at,
          minutes: reminder.minutes,
          title: task.title,
          body: "Repeating reminder",
          mode: task.reminderMode ?? "once",
        },
      ];
    })
  );
}

/** Projects the Android schedule from the workspace. Native retains absolute snooze times. */
export async function scheduleAndroidReminders(
  tasks: Task[],
  options: ReminderOptions,
  daily?: string
): Promise<void> {
  const now = new Date();
  const after = localDateTime(now);
  const until = localDateTime(new Date(now.getTime() + DAYS * 86_400_000));
  const active = tasks.filter((task) => task.completedAt === null && task.reminders?.length);
  const { quietHours, ...timing } = options;
  const ordinary = active.map((task) => ({
    ...task,
    reminders: task.reminders?.filter((reminder) => reminder.kind !== "interval"),
  }));
  const upcoming = upcomingAlarms(ordinary, [], after, until, timing, LIMIT);
  // Raw recent times let Android recognize reminders it postponed and distinguish them
  // from edits or deletions. The history does not take slots from the future schedule.
  const yesterday = new Date(Date.parse(`${after}Z`) - 86_400_000).toISOString().slice(0, 19);
  const maxRecent = ordinary.reduce((total, task) => total + (task.reminders?.length ?? 0), 0);
  const recent = upcomingAlarms(ordinary, [], yesterday, after, timing, maxRecent);
  const byId = new Map(active.map((task) => [task.id, task]));
  const memory = local();
  const stored = storedSnoozes(memory);
  const snoozes = toScheduledSnoozes(stored, byId, now.getTime());
  // A recurring task can advance beyond both the seven-day horizon and the alarm count limit.
  const occurrences = Object.fromEntries(
    active.flatMap((task) => (task.recurrence && task.due ? [[task.id, occurrence(task.due)]] : []))
  );
  await call("schedule", {
    alarms: JSON.stringify([...toScheduled(upcoming, byId), ...snoozes]),
    taskIds: [...byId.keys()],
    occurrences: JSON.stringify(occurrences),
    quietHours: quietHours ? JSON.stringify(quietHours) : undefined,
    recentAlarms: JSON.stringify(toScheduled(recent, byId)),
    intervals: JSON.stringify(toIntervals(active)),
    snoozeTime: options.time,
    summary: JSON.stringify(androidSummary(tasks, daily, options, now)),
  });
  const sent = new Set(snoozes.map((snooze) => snooze.taskId));
  forgetStoredSnoozes(
    memory,
    stored.filter((snooze) => {
      const task = byId.get(snooze?.taskId);
      return sent.has(snooze?.taskId) || (task && !matchesSnooze(snooze, task));
    })
  );
}

/** Queued actions the app understands, oldest first. */
export function toQueued(items: unknown): Queued[] {
  if (!Array.isArray(items)) return [];
  const actions = new Set<string>(["complete", "dismiss"]);
  return items.filter(
    (item): item is Queued =>
      typeof item?.taskId === "string" &&
      actions.has(item?.action) &&
      typeof item?.at === "number" &&
      (item.occurrence === undefined || typeof item.occurrence === "string")
  );
}

function nativeActionIds(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (item) => typeof item?.id === "string" && (item.action === "snooze" || item.action === "open")
    )
    .map(({ id }) => id);
}

/** A local `YYYY-MM-DDTHH:MM:SS` wall-clock time as a `Date`. */
export function wallClock(local: string): Date {
  const [date = "", time = ""] = local.split("T");
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  return new Date(year, month - 1, day, hours, minutes, seconds);
}

/** A stable 31-bit notification id for an alarm, so rescheduling replaces rather than adds. */
export function alarmId(alarm: Alarm): number {
  let hash = 0;
  for (const char of `${alarm.taskId}|${alarm.at}`) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  }
  return hash & 0x7fffffff;
}

async function plugin(): Promise<Plugin> {
  return import("@tauri-apps/plugin-notification");
}

/**
 * Permission and immediate notifications through the system. Android shows its dialog only twice,
 * so once the app has asked, "not granted" is `denied`: the way back is the system settings.
 */
export class MobileNotifier implements Notifier {
  constructor(private readonly memory: Memory | undefined = local()) {}

  async permission(): Promise<NotificationPermission> {
    if (await (await plugin()).isPermissionGranted()) return "granted";
    return this.memory?.getItem(ASKED) ? "denied" : "default";
  }

  async request(): Promise<NotificationPermission> {
    this.memory?.setItem(ASKED, "1");
    const state = await (await plugin()).requestPermission();
    if (state === "granted") {
      globalThis.dispatchEvent?.(new Event(GRANTED));
      return state;
    }
    return "denied";
  }

  async show(ring: Ring): Promise<void> {
    (await plugin()).sendNotification({
      title: ring.task.title,
      body: ring.body,
      channelId: CHANNEL,
      actionTypeId: ACTIONS,
      extra: {
        taskId: ring.task.id,
        ...(ring.task.recurrence && ring.task.due && { occurrence: occurrence(ring.task.due) }),
      },
    });
  }

  listen(handler: (taskId: string, action: Action, occurrence?: string) => void): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    plugin()
      .then((notification) =>
        notification.onAction((event) => {
          const taskId = event.notification?.extra?.taskId;
          if (typeof taskId !== "string") return;
          const action: Action =
            event.actionId === "complete" || event.actionId === "snooze" ? event.actionId : "open";
          const occurrence = event.notification?.extra?.occurrence;
          handler(taskId, action, typeof occurrence === "string" ? occurrence : undefined);
        })
      )
      .then((listener) => {
        if (stopped) listener.unregister();
        else stop = () => listener.unregister();
      })
      .catch((error: unknown) =>
        log("warn", "web.reminders.listen.failed", { error: String(error) })
      );
    return () => {
      stopped = true;
      stop?.();
    };
  }
}

/** Keeps the system's scheduled reminders in step with the tasks. */
export class MobileSchedule {
  private work: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stops: (() => void)[] = [];

  constructor(
    private readonly workspace: Workspace,
    private readonly reminders: Reminders,
    private readonly notifier: Notifier
  ) {}

  async start(): Promise<void> {
    await this.listenAlarms();
    const notification = await plugin();
    await notification.createChannel({
      id: CHANNEL,
      name: "Reminders",
      description: "Task reminders",
      importance: notification.Importance.High,
      vibration: true,
    });
    await notification.registerActionTypes([
      {
        id: ACTIONS,
        actions: [
          { id: "complete", title: "Complete" },
          { id: "snooze", title: `Snooze ${SNOOZE_MINUTES} min` },
        ],
      },
    ]);
    this.stops.push(
      this.notifier.listen((taskId, action, occurrence) => {
        const at = Date.now();
        this.enqueue(() =>
          this.reminders.handle(taskId, action, {
            at,
            keepDeadline: true,
            occurrence: occurrence ?? null,
          })
        )
          .then(() => this.soon())
          .catch((error: unknown) =>
            log("warn", "web.reminders.action.failed", { action, error: String(error) })
          );
      }),
      this.workspace.subscribe(() => this.soon())
    );
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      this.drain().finally(() => this.soon(0));
    };
    document.addEventListener("visibilitychange", visible);
    const granted = () => this.soon(0);
    window.addEventListener(GRANTED, granted);
    this.stops.push(
      () => document.removeEventListener("visibilitychange", visible),
      () => window.removeEventListener(GRANTED, granted)
    );
    await this.schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
    for (const stop of this.stops) stop();
    this.stops = [];
  }

  private soon(delay = SETTLE_MS): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.schedule().catch((error: unknown) =>
        log("warn", "web.reminders.schedule.failed", { error: String(error) })
      );
    }, delay);
  }

  /** Takes the actions pressed on Android alarms while the app was away, and listens for more. */
  private async listenAlarms(): Promise<void> {
    try {
      const { addPluginListener } = await import("@tauri-apps/api/core");
      const listener = await addPluginListener("alarms", "action", () => {
        this.drain().finally(() => this.soon());
      });
      this.stops.push(() => {
        listener.unregister().catch(() => undefined);
      });
    } catch (error) {
      log("warn", "web.reminders.listen.failed", { error: String(error) });
    }
    await this.drain();
  }

  /** Native code handles opening and snoozing before the web view receives the queue. */
  drain(): Promise<void> {
    return this.enqueue(async () => {
      try {
        const { actions } = await call<{ actions: unknown }>("pending");
        const queued = toQueued(actions).filter(
          (item): item is Queued & { id: string } => typeof item.id === "string"
        );
        const stored = await storedActions(
          queued,
          (item) =>
            this.reminders.handle(item.taskId, item.action, {
              at: item.at,
              keepDeadline: true,
              occurrence: item.occurrence,
            }),
          (item) => log("warn", "web.reminders.action.failed", { action: item.action })
        );
        const ids = [...stored, ...nativeActionIds(actions)];
        if (ids.length > 0) await call("ack", { ids });
      } catch (error) {
        log("warn", "web.reminders.pending.failed", { error: String(error) });
      }
    });
  }

  /** Replaces the pending reminders with the coming week's. */
  schedule(): Promise<void> {
    return this.enqueue(async () => {
      if ((await this.notifier.permission()) !== "granted") return;
      await scheduleAndroidReminders(
        this.workspace.getState().tasks,
        this.reminders.options(),
        summaryTime(this.workspace.settings())
      );
    });
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const result = this.work.then(job);
    this.work = result.catch(() => undefined);
    return result;
  }
}
