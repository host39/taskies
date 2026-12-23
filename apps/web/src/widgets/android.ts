// The Android home screen widgets (`docs/widgets.md`). The widgets cannot run the task rules,
// so the app hands them its lists (`snapshot.ts`) through the app's `widgets` plugin
// (`apps/apk/gen/android/.../WidgetPlugin.kt`) whenever the tasks change. A task
// ticked on a widget waits in a queue until the app runs again, which completes it here with the
// normal completion (a recurring task moves to its next date). Text typed in quick capture waits
// the same way and becomes a task here (`addCaptured`).

import { blockers } from "@taskies/wasm";
import { addCaptured, type Captured } from "@web/capture/capture";
import { log } from "@web/logging";
import { localDate } from "@web/views/dates";
import { snapshot } from "@web/widgets/snapshot";
import type { Workspace } from "@web/workspace/workspace";

/** Waits this long after a change before publishing, so typing does not rewrite the file. */
const SETTLE = 1_000;

type Pending = { ids: string[] };
type Launch = { route: string | null };
/** The capture queue as JSON text, `[{ "text": "...", "at": 0 }]`. */
type CaptureQueue = { items: string };

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(`plugin:widgets|${command}`, args);
}

/**
 * Completes the tasks ticked on a widget that are still open; returns how many it completed. A
 * parent with open subtasks stays open, and the widget shows it unticked on its next refresh.
 */
export async function completePending(workspace: Workspace, ids: string[]): Promise<number> {
  let done = 0;
  for (const id of new Set(ids)) {
    const task = workspace.task(id);
    if (!task || task.completedAt !== null) continue;
    if (blockers(workspace.getState().tasks, id).length > 0) continue;
    await workspace.toggleTask(id);
    done += 1;
  }
  return done;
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
        this.takeCaptured().catch((error: unknown) =>
          log("warn", "web.widgets.captured.failed", { error: String(error) })
        );
      });
      this.stops.push(() => {
        listener.unregister().catch(() => undefined);
      });
    } catch (error) {
      log("warn", "web.widgets.listen.failed", { error: String(error) });
    }
  }

  /** Completes the queued ticks and adds the queued text. */
  async drain(): Promise<void> {
    try {
      const { ids } = await call<Pending>("pending");
      const done = await completePending(this.workspace, ids ?? []);
      if (done > 0) log("info", "web.widgets.completed", { count: done });
    } catch (error) {
      log("warn", "web.widgets.pending.failed", { error: String(error) });
    }
    try {
      await this.takeCaptured();
    } catch (error) {
      log("warn", "web.widgets.captured.failed", { error: String(error) });
    }
  }

  /** Adds the text queued in quick capture as tasks. */
  private async takeCaptured(): Promise<void> {
    const { items } = await call<CaptureQueue>("captured");
    const added = await addCaptured(this.workspace, JSON.parse(items) as Captured[]);
    if (added > 0) log("info", "web.widgets.captured", { count: added });
  }

  /** Writes the lists for the widgets and asks them to redraw. */
  async publish(): Promise<void> {
    clearTimeout(this.timer);
    const { tasks, projects, sections } = this.workspace.getState();
    const lists = snapshot({ tasks, projects, sections }, localDate(new Date()));
    await call("publish", { snapshot: JSON.stringify(lists) });
  }
}
