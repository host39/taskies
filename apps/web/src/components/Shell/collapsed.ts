// Which tasks, sections, and projects are collapsed, kept in this browser so they stay collapsed
// after a reload. Keys are prefixed by kind ("task:1", "section:2", "project:3").

import { useSyncExternalStore } from "react";

const KEY = "taskies.collapsed";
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

/** Collapses an expanded key or expands a collapsed one. */
export function toggleCollapsed(key: string, collapse?: boolean): void {
  const next = new Set(read());
  const collapsed = collapse ?? !next.has(key);
  if (collapsed) next.add(key);
  else next.delete(key);
  current = next;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...next]));
  } catch {
    // Storage is blocked: the state lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

/** The collapsed keys; re-renders when they change. */
export function useCollapsed(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}

/** The ids of one kind that are collapsed ("task" gives the collapsed task ids). */
export function collapsedIds(keys: ReadonlySet<string>, kind: string): Set<string> {
  const prefix = `${kind}:`;
  return new Set(
    [...keys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
  );
}
