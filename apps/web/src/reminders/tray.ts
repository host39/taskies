// The desktop tray (`apps/native/src-tauri/src/tray.rs`): the running timer next to the icon,
// and the tray's Stop timer.

import { entryDuration } from "@taskies/wasm";
import { log } from "@web/logging";
import { spentLabel } from "@web/views/time";
import type { Workspace } from "@web/workspace/workspace";

/** What the tray shows for the running timers: the first running one, or `null`. */
export function trayLabel(workspace: Workspace, now: number): string | null {
  const timers = workspace.timers().filter((entry) => entry.pausedAt === null);
  const [first] = timers;
  if (!first) return null;
  const title = workspace.task(first.taskId)?.title ?? "Timer";
  const short = title.length > 30 ? `${title.slice(0, 29)}…` : title;
  const more = timers.length > 1 ? ` (+${timers.length - 1})` : "";
  return `${short} ${spentLabel(entryDuration(first, now))}${more}`;
}

/** Keeps the tray in step with the timers and stops them from the tray. Returns a stop function. */
export async function startTray(workspace: Workspace): Promise<() => void> {
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);
  let shown: string | null | undefined;
  const update = () => {
    const label = trayLabel(workspace, Date.now());
    if (label === shown) return;
    shown = label;
    invoke("tray_timer", { label }).catch((error: unknown) =>
      log("warn", "web.tray.update.failed", { error: String(error) })
    );
  };
  update();
  const unsubscribe = workspace.subscribe(update);
  const timer = setInterval(update, 30_000);
  const unlisten = await listen("timer-stop", () => {
    for (const entry of workspace.timers()) {
      workspace
        .stopTimer(entry.id)
        .catch((error: unknown) => log("warn", "web.tray.stop.failed", { error: String(error) }));
    }
  });
  return () => {
    unsubscribe();
    clearInterval(timer);
    unlisten();
  };
}

/** Start on login: whether it is on, and turning it on or off (desktop apps only). */
export async function autostart(): Promise<{
  enabled: () => Promise<boolean>;
  set: (on: boolean) => Promise<void>;
}> {
  const plugin = await import("@tauri-apps/plugin-autostart");
  return {
    enabled: plugin.isEnabled,
    set: (on) => (on ? plugin.enable() : plugin.disable()),
  };
}
