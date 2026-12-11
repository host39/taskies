// Reminders on Android and iOS (`docs/reminders.md`): the app does not run in the background on
// a phone, so it hands the system the alarms of the coming week ahead of time, and hands them
// again whenever tasks change or the app comes back to the front.
//
// Android: the app's `alarms` plugin (`apps/apk/gen/android/.../Alarms.kt`) rings
// them as exact alarms, also in Doze. "Ring five times" and "Ring until dismissed" ring like an
// alarm clock, with a looping sound and a lock screen alarm, until the person acts; what they
// pressed waits in a queue that the app takes here. iOS keeps at most 64 pending notifications,
// so the app schedules the first 50, and a repeating reminder rings again every minute.

import { type Alarm, type Task, upcomingAlarms } from "@taskies/wasm";
import type * as NotificationPlugin from "@tauri-apps/plugin-notification";
import { log } from "@web/logging";
import { isAndroid } from "@web/native";
import {
  type Action,
  describe,
  local,
  type Memory,
  type Notifier,
  type Reminders,
  type Ring,
  SNOOZE_MINUTES,
} from "@web/reminders/reminders";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

type Plugin = typeof NotificationPlugin;

/** The channel reminders ring on (Android). */
const CHANNEL = "reminders";

/** The action type that carries Complete and Snooze. */
const ACTIONS = "reminder";

/** How far ahead the app schedules, in days, and how many at most (iOS keeps 64 pending). */
const DAYS = 7;
const LIMIT = 50;

/** Waits this long after a change before scheduling again, so typing does not reschedule. */
const SETTLE = 2_000;

/** iOS rings a repeating reminder this many times, a minute apart (until dismissed: ten). */
const REPEATS = { once: 1, fiveTimes: 5, nonstop: 10 } as const;

const MINUTE = 60_000;

/** One alarm as the Android `alarms` plugin takes it. */
export type Scheduled = {
  id: number;
  taskId: string;
  title: string;
  body: string;
  /** Epoch milliseconds. */
  at: number;
  mode: Alarm["mode"];
};

/** An action pressed on an Android alarm, waiting for the app. */
export type Queued = { taskId: string; action: Action; at: number };

/** What an Android alarm needs: the lock screen alarm and exact times. */
export type Access = { fullScreen: boolean; exact: boolean };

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
export async function openAlarmSettings(kind: keyof Access): Promise<void> {
  await call("settings", { kind });
}

/** Opens the system page where the person turns Taskies' notifications back on. */
export async function openNotificationSettings(): Promise<void> {
  if (isAndroid()) {
    await call("settings", { kind: "notifications" });
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl("app-settings:");
}

/** The times an alarm rings on iOS: once, or a minute apart for a repeating mode. */
export function rings(alarm: Alarm): Date[] {
  const first = wallClock(alarm.at).getTime();
  return Array.from(
    { length: REPEATS[alarm.mode] },
    (_, index) => new Date(first + index * MINUTE)
  );
}

/** The alarms for the Android plugin. */
export function toScheduled(alarms: Alarm[], tasks: Map<string, Task>): Scheduled[] {
  return alarms.flatMap((alarm) => {
    const task = tasks.get(alarm.taskId);
    if (!task) return [];
    return [
      {
        id: alarmId(alarm),
        taskId: task.id,
        title: task.title,
        body: describe(alarm, task),
        at: wallClock(alarm.at).getTime(),
        mode: alarm.mode,
      },
    ];
  });
}

/** Queued actions the app understands, oldest first. */
export function toQueued(items: unknown): Queued[] {
  if (!Array.isArray(items)) return [];
  const actions = new Set<string>(["open", "complete", "snooze", "dismiss"]);
  return items.filter(
    (item): item is Queued =>
      typeof item?.taskId === "string" && actions.has(item?.action) && typeof item?.at === "number"
  );
}

/** A local `YYYY-MM-DDTHH:MM:SS` wall-clock time as a `Date`. */
export function wallClock(local: string): Date {
  const [date = "", time = ""] = local.split("T");
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  return new Date(year, month - 1, day, hours, minutes, seconds);
}

/** A stable 31-bit notification id for an alarm, so rescheduling replaces rather than adds. */
export function alarmId(alarm: Alarm, repeat = 0): number {
  let hash = 0;
  const key = repeat > 0 ? `${alarm.taskId}|${alarm.at}|${repeat}` : `${alarm.taskId}|${alarm.at}`;
  for (const char of key) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  }
  return hash & 0x7fffffff;
}

async function plugin(): Promise<Plugin> {
  return import("@tauri-apps/plugin-notification");
}

/**
 * Permission and immediate notifications through the system. The system shows its dialog only
 * a limited number of times (Android twice, iOS once), so once the app has asked, "not granted"
 * is `denied`: the way back is the system settings.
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
      extra: { taskId: ring.task.id },
    });
  }

  listen(handler: (taskId: string, action: Action) => void): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    plugin()
      .then((notification) =>
        notification.onAction((event) => {
          const taskId = event.notification?.extra?.taskId;
          if (typeof taskId !== "string") return;
          const action: Action =
            event.actionId === "complete" || event.actionId === "snooze" ? event.actionId : "open";
          handler(taskId, action);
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
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stops: (() => void)[] = [];

  constructor(
    private readonly workspace: Workspace,
    private readonly reminders: Reminders,
    private readonly notifier: Notifier
  ) {}

  async start(): Promise<void> {
    if (isAndroid()) await this.listenAlarms();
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
      this.notifier.listen((taskId, action) => {
        this.reminders
          .handle(taskId, action)
          .then(() => this.soon())
          .catch((error: unknown) =>
            log("warn", "web.reminders.action.failed", { action, error: String(error) })
          );
      }),
      this.workspace.subscribe(() => this.soon())
    );
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      if (isAndroid()) this.drain().finally(() => this.soon(0));
      else this.soon(0);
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

  private soon(delay = SETTLE): void {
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

  /** Completes or snoozes what was pressed on Android alarms, as of when it was pressed. */
  async drain(): Promise<void> {
    try {
      const { actions } = await call<{ actions: unknown }>("pending");
      for (const item of toQueued(actions)) {
        // Opening went to the task already (the alarm opened the app at it).
        if (item.action === "open") continue;
        await this.reminders.handle(item.taskId, item.action, item.at);
      }
    } catch (error) {
      log("warn", "web.reminders.pending.failed", { error: String(error) });
    }
  }

  /** Replaces the pending reminders with the coming week's. */
  async schedule(): Promise<void> {
    if ((await this.notifier.permission()) !== "granted") return;
    const notification = await plugin();
    const now = new Date();
    const after = localDateTime(now);
    const until = localDateTime(new Date(now.getTime() + DAYS * 86_400_000));
    const tasks = this.workspace.getState().tasks.filter((task) => task.reminders?.length);
    const upcoming = upcomingAlarms(
      tasks,
      this.reminders.snoozes(),
      after,
      until,
      this.reminders.options(),
      LIMIT
    );
    const pending = await notification.pending();
    await notification.cancel(pending.map((item) => item.id));
    const byId = new Map<string, Task>(tasks.map((task) => [task.id, task]));
    if (isAndroid()) {
      await call("schedule", { alarms: JSON.stringify(toScheduled(upcoming, byId)) });
      return;
    }
    let left = LIMIT;
    for (const alarm of upcoming) {
      const task = byId.get(alarm.taskId);
      if (!task) continue;
      for (const [repeat, at] of rings(alarm).entries()) {
        if (left <= 0) return;
        left -= 1;
        notification.sendNotification({
          id: alarmId(alarm, repeat),
          title: task.title,
          body: describe(alarm, task),
          channelId: CHANNEL,
          actionTypeId: ACTIONS,
          extra: { taskId: task.id },
          schedule: notification.Schedule.at(at, false, true),
        });
      }
    }
  }
}
