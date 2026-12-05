// Notifications in the Tauri apps: the app shows them (`apps/native/src-tauri/src/notify.rs`),
// also while the window is hidden, and sends back what the person pressed.

import type { Action, Notifier, Ring } from "@web/reminders/reminders";

type Event = { payload: { taskId: string; action: Action } };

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
      },
    });
  }

  listen(handler: (taskId: string, action: Action) => void): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("reminder-action", (event: Event) =>
          handler(event.payload.taskId, event.payload.action)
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
