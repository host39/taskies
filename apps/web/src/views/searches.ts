// The search box's recent searches, newest first, kept in this browser.

/** How many recent searches are kept. */
export const RECENT_LIMIT = 8;

const KEY = "taskies.searches";
/** Set while search history is off (Settings, General). */
const OFF = "taskies.searches.off";

/** Whether recent searches are kept; on unless turned off. */
export function historyOn(): boolean {
  try {
    return globalThis.localStorage?.getItem(OFF) === null;
  } catch {
    return true;
  }
}

/** Turns search history on or off; off forgets what is kept. */
export function setHistory(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.removeItem(OFF);
    else {
      globalThis.localStorage?.setItem(OFF, "1");
      clearRecent();
    }
  } catch {
    // Storage is blocked: nothing is kept either way.
  }
}

/** `list` with `query` moved to the front; blank queries are ignored, case-blind duplicates dropped. */
export function addRecent(list: string[], query: string, limit = RECENT_LIMIT): string[] {
  const text = query.trim();
  if (!text) return list;
  const rest = list.filter((item) => item.toLowerCase() !== text.toLowerCase());
  return [text, ...rest].slice(0, limit);
}

/** The stored recent searches; an empty list when storage is blocked or holds junk. */
export function loadRecent(): string[] {
  if (!historyOn()) return [];
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    return Array.isArray(stored)
      ? stored.filter((item): item is string => typeof item === "string").slice(0, RECENT_LIMIT)
      : [];
  } catch {
    return [];
  }
}

/** Remembers a search and returns the new list. */
export function rememberSearch(query: string): string[] {
  if (!historyOn()) return [];
  const list = addRecent(loadRecent(), query);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(list));
  } catch {
    // Storage is blocked: the list lasts until the page reloads.
  }
  return list;
}

/** Forgets every recent search. */
export function clearRecent(): void {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch {
    // Nothing stored, nothing to clear.
  }
}
