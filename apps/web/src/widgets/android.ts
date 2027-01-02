// The Android home screen widgets (`docs/widgets.md`). The widgets cannot run the task rules,
// so the app hands them its lists (`snapshot.ts`) through the app's `widgets` plugin
// (`apps/apk/gen/android/.../WidgetPlugin.kt`) whenever the tasks change. A task
// ticked on a widget waits in a queue until the app runs again, which completes it here with the
// normal completion (a recurring task moves to its next date). Text typed in quick capture waits
// the same way and becomes a task here (`addCaptured`).

import { storedActions } from "@web/background/actions";
import { addCaptured, type Captured } from "@web/capture/capture";
import { log } from "@web/logging";
import { localDate } from "@web/views/dates";
import { snapshot } from "@web/widgets/snapshot";
import type { Workspace } from "@web/workspace/workspace";

/** Waits this long after a change before publishing, so typing does not rewrite the file. */
const SETTLE = 1_000;

type Tick = { id: string; taskId: string; occurrence?: string };
type Capture = Captured & { id: string };
type Launch = { route: string | null };

function ticks(items: unknown): Tick[] {
  return Array.isArray(items)
    ? items.filter(
        (item): item is Tick =>
          typeof item?.id === "string" &&
          typeof item.taskId === "string" &&
          (item.occurrence === undefined || typeof item.occurrence === "string")
      )
    : [];
}

function captures(items: unknown): Capture[] {
  return Array.isArray(items)
    ? items.filter(
        (item): item is Capture =>
          typeof item?.id === "string" && typeof item.text === "string" && Number.isFinite(item.at)
      )
    : [];
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(`plugin:widgets|${command}`, args);
}

/** Shows `route` in the running app, as a link inside the app would. */
export function openRoute(route: string): void {
  globalThis.history.pushState(null, "", route);
  globalThis.dispatchEvent(new PopStateEvent("popstate"));
}

/** Keeps the widgets in step with the tasks and takes what was done on them. */
export class AndroidWidgets {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stops: (() => void)[] = [];
  private drainUntil = Promise.resolve();

  constructor(
    private readonly workspace: Workspace,
    private readonly open: (route: string) => void = openRoute
  ) {}

  /** The route a widget opened the app with, once; null when the app was opened otherwise. */
  async launch(): Promise<string | null> {
    try {
      const { route } = await call<Launch>("launch");
      // Only a path in this app: `//host` would leave it.
      return route && /^\/(?!\/)/.test(route) ? route : null;
    } catch (error) {
      log("warn", "web.widgets.launch.failed", { error: String(error) });
      return null;
    }
  }

  /** Completes queued ticks, publishes the lists, and follows changes from now on. */
  async start(): Promise<void> {
    this.stops.push(this.workspace.subscribe(() => this.soon()));
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      this.resume().catch((error: unknown) =>
        log("warn", "web.widgets.resume.failed", { error: String(error) })
      );
    };
    document.addEventListener("visibilitychange", visible);
    this.stops.push(() => document.removeEventListener("visibilitychange", visible));
    await this.listenCaptures();
    await this.drain();
    await this.publish();
  }

  stop(): void {
    clearTimeout(this.timer);
    for (const stop of this.stops) stop();
    this.stops = [];
  }

  /** Back in front: a widget may have queued ticks or opened the app at a list or task. */
  private async resume(): Promise<void> {
    const route = await this.launch();
    if (route) this.open(route);
    await this.drain();
    await this.publish();
  }

  private soon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.publish().catch((error: unknown) =>
        log("warn", "web.widgets.publish.failed", { error: String(error) })
      );
    }, SETTLE);
  }

  /** Quick capture saved text while the app runs in the background: add it right away. */
  private async listenCaptures(): Promise<void> {
    try {
      const { addPluginListener } = await import("@tauri-apps/api/core");
      const listener = await addPluginListener("widgets", "captured", () => {
        void this.drain();
      });
      this.stops.push(() => {
        listener.unregister().catch(() => undefined);
      });
    } catch (error) {
      log("warn", "web.widgets.listen.failed", { error: String(error) });
    }
  }

  /** Completes the queued ticks and adds the queued text. */
  drain(): Promise<void> {
    const next = this.drainUntil.then(async () => {
      await this.deliver("pending", ticks, (item) => this.complete(item));
      await this.deliver("captured", captures, async (item) => {
        if (!(await addCaptured(this.workspace, [item]))) throw new Error("Empty capture");
      });
    });
    this.drainUntil = next.catch(() => undefined);
    return next;
  }

  private async deliver<Item extends { id: string }>(
    kind: "pending" | "captured",
    decode: (items: unknown) => Item[],
    apply: (item: Item) => Promise<void>
  ): Promise<void> {
    try {
      const { items } = await call<{ items: unknown }>(kind);
      const ids = await storedActions(decode(items), apply, () =>
        log("warn", "web.widgets.action.failed", { kind })
      );
      if (ids.length > 0) await call(`ack_${kind}`, { ids });
    } catch {
      log("warn", "web.widgets.queue.failed", { kind });
    }
  }

  private async complete(item: Tick): Promise<void> {
    const { taskId, occurrence } = item;
    if (this.workspace.quarantined("tasks", taskId)) throw new Error("Unavailable task");
    await this.workspace.completeOccurrence(taskId, occurrence);
  }

  /** Writes the lists for the widgets and asks them to redraw. */
  async publish(): Promise<void> {
    clearTimeout(this.timer);
    const { tasks, projects, sections } = this.workspace.getState();
    const lists = snapshot({ tasks, projects, sections }, localDate(new Date()));
    await call("publish", { snapshot: JSON.stringify(lists) });
  }
}
