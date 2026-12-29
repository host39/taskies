// Sync while the Android app is not on screen (`docs/sync.md`, "Android Background Sync").
// `SyncWorker.kt` calls `taskiesSync()` until it answers how the sync ended: in the app's own page
// while that is still in memory, else in a page without a window (`startBackgroundPage`).

import { loadDomain } from "@taskies/wasm";
import { hostFetch, hostInvoke, type Port } from "@web/background/host";
import { log } from "@web/logging";
import { routeFetch } from "@web/native";
import { MobileSchedule, scheduleAndroidReminders } from "@web/reminders/mobile";
import { reminderOptions, summaryTime } from "@web/reminders/options";
import { type Notifier, Reminders } from "@web/reminders/reminders";
import { NativeStore } from "@web/store/native";
import { SETTINGS } from "@web/store/types";
import { syncAdapters } from "@web/sync/adapters";
import { Sync } from "@web/sync/engine";
import { NativeKeys } from "@web/sync/keys";
import { AndroidWidgets } from "@web/widgets/android";
import { reviewStored } from "@web/workspace/recovery";
import { Workspace } from "@web/workspace/workspace";

type Answer = "running" | "done" | "failed";

/** Runs `job` when the worker asks for a sync, and tells it how that ended once. */
export function answerWorker(job: (remindersOnly: boolean) => Promise<void>): void {
  let state: { remindersOnly: boolean; answer: Answer } | undefined;
  (globalThis as { taskiesSync?: (remindersOnly?: boolean) => Answer }).taskiesSync = (
    remindersOnly = false
  ) => {
    if (state?.answer === "running") return "running";
    if (state?.remindersOnly === remindersOnly) {
      const { answer } = state;
      state = undefined;
      return answer;
    }
    const request = { remindersOnly, answer: "running" as Answer };
    state = request;
    job(remindersOnly).then(
      () => {
        request.answer = "done";
      },
      (error: unknown) => {
        log("warn", "web.sync.background.failed", { error: String(error) });
        request.answer = "failed";
      }
    );
    return "running";
  };
}

type Parts = {
  sync: Pick<Sync, "runAll" | "idle" | "getState">;
  widgets: Pick<AndroidWidgets, "drain" | "publish">;
  schedule: Pick<MobileSchedule, "drain" | "schedule">;
};

/**
 * One background sync: what was done on widgets and alarms goes out with it, and what came in
 * reaches the widgets and the scheduled reminders. `stored` runs once the queues are stored.
 */
export async function backgroundSync(
  { sync, widgets, schedule }: Parts,
  stored?: () => Promise<void>
): Promise<void> {
  await widgets.drain();
  await schedule.drain();
  await stored?.();
  await sync.runAll();
  // `runAll` does not wait for a run that was already going.
  await Promise.all(sync.getState().accounts.map(({ id }) => sync.idle(id)));
  await widgets.publish();
  await schedule.schedule();
}

/** The page without a window: only the store, the sync, the widgets and the reminders. */
export function startBackgroundPage(port: Port): void {
  const invoke = hostInvoke(port);
  // The modules shared with the app reach Tauri's `invoke` through these.
  Object.assign(globalThis, { isTauri: true, __TAURI_INTERNALS__: { invoke } });
  globalThis.fetch = routeFetch(
    globalThis.fetch.bind(globalThis),
    hostFetch(invoke),
    globalThis.location.origin
  );
  answerWorker(async (remindersOnly) => {
    await loadDomain();
    const store = new NativeStore(invoke);
    if (remindersOnly) {
      if (!(await invoke<boolean>("plugin:notification|is_permission_granted"))) return;
      const snapshot = await store.load();
      reviewStored(snapshot);
      const settings = snapshot.settings.find((row) => row.id === SETTINGS);
      await scheduleAndroidReminders(
        snapshot.tasks,
        reminderOptions(settings),
        summaryTime(settings)
      );
      return;
    }
    const workspace = await Workspace.open(store);
    // DAVx⁵ lists need the app's activity, so they wait for the open app.
    const sync = await Sync.open(workspace, store, syncAdapters(), {
      keys: new NativeKeys(invoke),
    });
    const notifier: Notifier = {
      permission: async () =>
        (await invoke<boolean>("plugin:notification|is_permission_granted")) ? "granted" : "denied",
      request: async () => "denied",
      show: async () => undefined,
      listen: () => () => undefined,
    };
    const schedule = new MobileSchedule(workspace, new Reminders(workspace, notifier), notifier);
    await backgroundSync({ sync, widgets: new AndroidWidgets(workspace), schedule }, () =>
      invoke("queues_stored")
    );
  });
}
