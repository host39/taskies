// Notifications in the browser: shown while a Taskies tab is open. Clicking one opens the task;
// the browser offers no Complete or Snooze buttons without a service worker.

import { SUMMARY_TITLE } from "@web/reminders/daily";
import type { Action, Notifier, Ring } from "@web/reminders/reminders";

export class BrowserNotifier implements Notifier {
  private handlers = new Set<(taskId: string, action: Action) => void>();

  async permission(): Promise<NotificationPermission> {
    return typeof Notification === "undefined" ? "denied" : Notification.permission;
  }

  async request(): Promise<NotificationPermission> {
    if (typeof Notification === "undefined") return "denied";
    return Notification.requestPermission();
  }

  async show(ring: Ring): Promise<void> {
    if ((await this.permission()) !== "granted") return;
    const notification = new Notification(ring.task.title, {
      body: ring.body,
      tag: `taskies-${ring.task.id}`,
      requireInteraction: ring.sticky,
    });
    notification.onclick = () => {
      globalThis.focus?.();
      notification.close();
      for (const handler of this.handlers) handler(ring.task.id, "open");
    };
  }

  async showSummary(body: string): Promise<boolean> {
    if ((await this.permission()) !== "granted") return false;
    const notice = new Notification(SUMMARY_TITLE, { body, tag: "taskies-daily-summary" });
    notice.onclick = () => {
      globalThis.focus?.();
      notice.close();
    };
    return true;
  }

  listen(handler: (taskId: string, action: Action) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
}
