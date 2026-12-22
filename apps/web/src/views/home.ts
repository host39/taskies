// What Home (the Today page) shows and in which order, kept in this browser: a phone and a desk
// may want different sections.

import { useSyncExternalStore } from "react";

export const HOME_SECTIONS = [
  { id: "overdue", title: "Overdue", side: false },
  { id: "today", title: "Today", side: false },
  { id: "next", title: "Next Days", side: false },
  { id: "timer", title: "Timer", side: true },
  { id: "habits", title: "Habits Due", side: true },
  { id: "sync", title: "Sync", side: true },
] as const;

export type HomeSection = (typeof HOME_SECTIONS)[number]["id"];

export const NEXT_DAYS = [3, 7, 14, 30] as const;

export type Home = {
  /** Every section in its order. */
  order: HomeSection[];
  hidden: HomeSection[];
  /** How many days "Next Days" looks ahead. */
  days: number;
};

const KEY = "taskies.home";
const IDS: HomeSection[] = HOME_SECTIONS.map((section) => section.id);
export const DEFAULT_HOME: Home = { order: IDS, hidden: [], days: 7 };

function known(value: unknown): HomeSection[] {
  return Array.isArray(value) ? IDS.filter((id) => value.includes(id)) : [];
}

/** Reads stored text; anything unknown is left out and missing sections go last. */
export function parseHome(text: string | null | undefined): Home {
  try {
    const stored = JSON.parse(text ?? "{}") as Partial<Record<keyof Home, unknown>>;
    const listed = Array.isArray(stored.order) ? stored.order : [];
    const order = [...new Set(listed)].filter((id): id is HomeSection => IDS.includes(id));
    return {
      order: [...order, ...IDS.filter((id) => !order.includes(id))],
      hidden: known(stored.hidden),
      days: NEXT_DAYS.find((days) => days === stored.days) ?? DEFAULT_HOME.days,
    };
  } catch {
    return DEFAULT_HOME;
  }
}

const listeners = new Set<() => void>();
let current: Home | null = null;

function read(): Home {
  if (current) return current;
  let text: string | null = null;
  try {
    text = globalThis.localStorage?.getItem(KEY) ?? null;
  } catch {
    // Storage is blocked: the defaults show.
  }
  current = parseHome(text);
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Changes the sections and shows the change at once. */
export function changeHome(patch: Partial<Home>): void {
  current = { ...read(), ...patch };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage is blocked: the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

/** Home's sections; re-renders when they change. */
export function useHome(): Home {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_HOME);
}
