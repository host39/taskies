// Reminders on Android and iOS (`docs/reminders.md`): the app does not run in the background on
// a phone, so it hands the system the alarms of the coming week ahead of time, and hands them
// again whenever tasks change or the app comes back to the front. Android rings them as exact
// alarms, also in Doze; iOS keeps at most 64 pending, so the app schedules the first 50.

import { type Alarm, type Task, upcomingAlarms } from "@taskies/wasm";
import type * as NotificationPlugin from "@tauri-apps/plugin-notification";
import { log } from "@web/logging";
import {
  type Action,
  describe,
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

/** Permission and immediate notifications through the system, for the settings page. */
export class MobileNotifier implements Notifier {
  async permission(): Promise<NotificationPermission> {
    return (await (await plugin()).isPermissionGranted()) ? "granted" : "default";
  }

  async request(): Promise<NotificationPermission> {
    return (await plugin()).requestPermission();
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
      if (document.visibilityState === "visible") this.soon(0);
    };
    document.addEventListener("visibilitychange", visible);
    this.stops.push(() => document.removeEventListener("visibilitychange", visible));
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

  /** Replaces the pending reminders with the coming week's. */
  async schedule(): Promise<void> {
    if ((await this.notifier.permission()) !== "granted") return;
    const notification = await plugin();
    const now = new Date();
    const after = localDateTime(now);
    const until = localDateTime(new Date(now.getTime() + DAYS * 86_400_000));
    const tasks = this.workspace.getState().tasks.filter((task) => task.reminders?.length);
    const alarms = upcomingAlarms(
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
    for (const alarm of alarms) {
      const task = byId.get(alarm.taskId);
      if (!task) continue;
      notification.sendNotification({
        id: alarmId(alarm),
        title: task.title,
        body: describe(alarm, task),
        channelId: CHANNEL,
        actionTypeId: ACTIONS,
        extra: { taskId: task.id },
        schedule: notification.Schedule.at(wallClock(alarm.at), false, true),
      });
    }
  }
}
