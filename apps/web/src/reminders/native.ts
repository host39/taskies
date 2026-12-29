// Notifications in the Tauri apps: the app shows them (`apps/dca/src/notify.rs`),
// also while the window is hidden, and sends back what the person pressed.

import { type Action, type Notifier, occurrence, type Ring } from "@web/reminders/reminders";

type Event = {
  payload: { taskId: string; action: Action; occurrence?: string | null; notificationId?: string };
};

export class NativeNotifier implements Notifier {
  async permission(): Promise<NotificationPermission> {
    return "granted";
  }

  async request(): Promise<NotificationPermission> {
    return "granted";
  }

  async show(ring: Ring): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("notify", {
      reminder: {
        taskId: ring.task.id,
        title: ring.task.title,
        body: ring.body,
        sticky: ring.sticky,
        occurrence: ring.task.recurrence && ring.task.due ? occurrence(ring.task.due) : null,
      },
    });
  }

  async showSummary(body: string): Promise<boolean> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("notify_summary", { body });
    return true;
  }

  async acknowledgeSnooze(notificationId: string): Promise<void> {
    const { emit } = await import("@tauri-apps/api/event");
    await emit(`reminder-snooze-accepted/${notificationId}`);
  }

  listen(
    handler: (
      taskId: string,
      action: Action,
      occurrence?: string | null,
      notificationId?: string
    ) => void
  ): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("reminder-action", (event: Event) =>
          handler(
            event.payload.taskId,
            event.payload.action,
            event.payload.occurrence,
            event.payload.notificationId
          )
        )
      )
      .then((unlisten) => {
        if (stopped) unlisten();
        else stop = unlisten;
      });
    return () => {
      stopped = true;
      stop?.();
    };
  }
}
