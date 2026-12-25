// Which lists show tasks that start later (hide until), kept in this browser. The domain's
// `ViewOptions` has no field for it yet, so it lives next to the stored options.

import { useSyncExternalStore } from "react";

const KEY = "taskies.show-later";
const EMPTY: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let current: ReadonlySet<string> | null = null;

function load(): ReadonlySet<string> {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : []);
  } catch {
    return EMPTY;
  }
}

function read(): ReadonlySet<string> {
  current ??= load();
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Shows or hides the tasks starting later in `view`. */
export function setShowLater(view: string, show: boolean): void {
  const next = new Set(read());
  if (show) next.add(view);
  else next.delete(view);
  current = next;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...next]));
  } catch {
    // Storage is blocked: the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

/** Keep the original preference until the source project has been retired. */
export function copyShowLater(projects: ReadonlyMap<string, string>): void {
  const selected = read();
  for (const [source, target] of projects) {
    if (selected.has(`project:${source}`)) setShowLater(`project:${target}`, true);
  }
}

/** Whether `view` shows the tasks starting later; re-renders when it changes. */
export function useShowLater(view: string): boolean {
  return useSyncExternalStore(subscribe, read, () => EMPTY).has(view);
}
