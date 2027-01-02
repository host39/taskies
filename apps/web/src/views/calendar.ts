// The calendar page's view state as data: which view it remembers, how previous and next move,
// the period title, the heat-map level, and its keys. Which tasks fall on which day is the
// domain's job (`calendarDays`, `calendarCounts`, `calendarRange`); this module only handles
// dates as the page shows them.

import type { CalendarOptions, CalendarView, DateRange } from "@taskies/wasm";
import { addDays, daysBetween } from "@web/views/dates";
import type { Scope } from "@web/views/scope";

export const VIEWS: readonly { value: CalendarView; label: string }[] = [
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "year", label: "Year" },
];

/** The first day of the week, 1 (Monday) to 7 (Sunday). Settings have no week start yet. */
export const WEEK_START = 1;

const VIEW_KEY = "taskies.upcoming.view";

export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const SHORT_MONTHS = MONTHS.map((name) => name.slice(0, 3));

/** Weekday names in the order `Date.getDay` counts them, from Sunday. */
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** What Upcoming shows: a list of the next days, or the calendar by week, month or year. */
export type UpcomingView = "list" | CalendarView;

function isView(value: unknown): value is UpcomingView {
  return value === "list" || value === "week" || value === "month" || value === "year";
}

/** The view last picked in Upcoming, or `fallback`. */
export function loadView(
  fallback: UpcomingView,
  storage: Pick<Storage, "getItem"> | undefined = safeStorage()
): UpcomingView {
  try {
    const value = storage?.getItem(VIEW_KEY);
    return isView(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

export function saveView(
  view: UpcomingView,
  storage: Pick<Storage, "setItem"> | undefined = safeStorage()
): void {
  try {
    storage?.setItem(VIEW_KEY, view);
  } catch {
    // Storage is blocked: the view resets next time, which is harmless.
  }
}

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function parts(date: string): [number, number, number] {
  const [year = 1970, month = 1, day = 1] = date.split("-").map(Number);
  return [year, month, day];
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** The first day of `date`'s month moved by `months`. */
export function addMonths(date: string, months: number): string {
  const [year, month] = parts(date);
  const index = year * 12 + (month - 1) + months;
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}-01`;
}

/** The date the view shows after moving one period back (`-1`) or forward (`1`). */
export function step(view: CalendarView, date: string, direction: -1 | 1): string {
  if (view === "week") return addDays(date, 7 * direction);
  if (view === "month") return addMonths(date, direction);
  return addMonths(date, 12 * direction);
}

/** "December 2026", "30 Nov to 6 Dec 2026", or "2026". */
export function periodTitle(view: CalendarView, anchor: string, range: DateRange): string {
  const [year, month] = parts(anchor);
  if (view === "year") return String(year);
  if (view === "month") return `${MONTHS[month - 1]} ${year}`;
  const [fromYear, fromMonth, fromDay] = parts(range.from);
  const [toYear, toMonth, toDay] = parts(range.to);
  const start =
    fromYear === toYear
      ? `${fromDay} ${SHORT_MONTHS[fromMonth - 1]}`
      : `${fromDay} ${SHORT_MONTHS[fromMonth - 1]} ${fromYear}`;
  return `${start} to ${toDay} ${SHORT_MONTHS[toMonth - 1]} ${toYear}`;
}

/** The weekday names of a grid's columns, from `range.from`. */
export function weekdayNames(from: string): string[] {
  return Array.from({ length: 7 }, (_, index) => {
    const [year, month, day] = parts(addDays(from, index));
    return WEEKDAYS[new Date(year, month - 1, day, 12).getDay()] ?? "";
  });
}

/** The day of the month, as a number. */
export function dayNumber(date: string): number {
  return parts(date)[2];
}

/** Whether `date` is in `anchor`'s month. */
export function sameMonth(date: string, anchor: string): boolean {
  return date.slice(0, 7) === anchor.slice(0, 7);
}

/** Every date from `from` through `to`. */
export function datesIn(range: DateRange): string[] {
  const length = daysBetween(range.from, range.to) + 1;
  return Array.from({ length }, (_, index) => addDays(range.from, index));
}

/** The heat-map level of a day: 0 (nothing) to 4 (the busiest days of the year). */
export function heat(count: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || max <= 0) return 0;
  const level = Math.ceil((count / max) * 4);
  return Math.min(4, Math.max(1, level)) as 1 | 2 | 3 | 4;
}

/** Minutes after midnight of an `HH:MM:SS` time. */
export function minutes(time: string): number {
  const [hours = 0, mins = 0] = time.split(":").map(Number);
  return hours * 60 + mins;
}

/** What a key press on the calendar page does, if anything. */
export type CalendarKey = { kind: "step"; direction: -1 | 1 } | { kind: "today" };

/** Reads a key press that no text field, modifier or other handler took. */
export function calendarKey(key: string): CalendarKey | null {
  if (key === "n") return { kind: "step", direction: 1 };
  if (key === "p") return { kind: "step", direction: -1 };
  if (key === ".") return { kind: "today" };
  return null;
}

/** The day an arrow key moves to in a seven-column grid, or `null` for another key. */
export function arrowTarget(key: string, date: string): string | null {
  const moves: Record<string, number> = {
    ArrowLeft: -1,
    ArrowRight: 1,
    ArrowUp: -7,
    ArrowDown: 7,
  };
  const offset = moves[key];
  return offset === undefined ? null : addDays(date, offset);
}

/** The domain's options for a filter. `children` are the project's sub-projects, which it covers. */
export function toOptions(
  filter: Omit<Scope, "accountId">,
  children: string[] = []
): CalendarOptions {
  return {
    completed: filter.completed,
    projects: filter.projectId ? [filter.projectId, ...children] : [],
    labels: filter.labelId ? [filter.labelId] : [],
    priority: filter.priority,
  };
}
