import { SUMMARY_TITLE } from "@web/reminders/daily";
import type { Action, Notifier, Ring } from "@web/reminders/reminders";
import { linkActions } from "@web/routes/path";

export class BrowserNotifier implements Notifier {
  private handlers = new Set<(taskId: string, action: Action) => void>();
  private readonly deliveryListeners = new Set<() => void>();
  private failed = false;

  deliveryUnavailable = (): boolean => this.failed || typeof Notification === "undefined";

  subscribeDelivery = (listener: () => void): (() => void) => {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  };

  async permission(): Promise<NotificationPermission> {
    return typeof Notification === "undefined" ? "denied" : Notification.permission;
  }

  async request(): Promise<NotificationPermission> {
    if (typeof Notification === "undefined") return "denied";
    return Notification.requestPermission();
  }

  async show(ring: Ring): Promise<void> {
    if ((await this.permission()) !== "granted") return;
    await this.display(
      ring.task.title,
      { body: ring.body, tag: `taskies-${ring.task.id}`, requireInteraction: ring.sticky },
      ring.task.id
    );
  }

  async showSummary(body: string): Promise<boolean> {
    if ((await this.permission()) !== "granted") return false;
    await this.display(SUMMARY_TITLE, { body, tag: "taskies-daily-summary" });
    return true;
  }

  private async display(
    title: string,
    options: NotificationOptions,
    taskId?: string
  ): Promise<void> {
    try {
      const registration = await globalThis.navigator?.serviceWorker?.getRegistration();
      if (registration?.active) {
        await registration.showNotification(title, {
          ...options,
          data: taskId ? { kind: "taskies-reminder", taskId } : { kind: "taskies-summary" },
        });
        this.setFailed(false);
        return;
      }
    } catch {
      // Registration may exist before its worker can show a notification.
    }
    try {
      const notice = new Notification(title, options);
      notice.onclick = () => {
        globalThis.focus?.();
        notice.close();
        if (taskId) for (const handler of this.handlers) handler(taskId, "open");
      };
      this.setFailed(false);
    } catch (error) {
      this.setFailed(true);
      throw error;
    }
  }

  private setFailed(failed: boolean): void {
    if (failed === this.failed) return;
    this.failed = failed;
    for (const listener of this.deliveryListeners) listener();
  }

  listen(handler: (taskId: string, action: Action) => void): () => void {
    this.handlers.add(handler);
    const worker = globalThis.navigator?.serviceWorker;
    const clicked = ({ data }: MessageEvent) => {
      if (data?.type !== "reminder-click" || typeof data.search !== "string") return;
      const { task } = linkActions(data.search);
      if (task) handler(task, "open");
    };
    worker?.addEventListener("message", clicked);
    return () => {
      this.handlers.delete(handler);
      worker?.removeEventListener("message", clicked);
    };
  }
}
