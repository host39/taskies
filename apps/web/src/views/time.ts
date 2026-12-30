// Time tracking as the screens show it (#17): durations in words and on a clock, the timer menu
// items, and the report page's choices. Every rule (timers, pauses, totals, reports, CSV) is the
// domain's (`startTimer`, `timeTotals`, `timeSummary`, `timeCsv` in `@taskies/wasm`); this module
// only turns milliseconds into text.

import type { DateRange, TimeEntry, TimeGroup, TimePeriod } from "@taskies/wasm";
import { addMonths, periodTitle } from "@web/views/calendar";
import { addDays, dayHeading, localDateTime } from "@web/views/dates";

const MINUTE = 60_000;

/** "2h 05m", "45m", "0m": time spent, rounded down to the minute. */
export function spentLabel(millis: number): string {
  const minutes = Math.floor(Math.max(0, millis) / MINUTE);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return `${hours}h ${String(rest).padStart(2, "0")}m`;
}

/** An estimate in minutes as text: "1h 30m", "2h", "45m". */
export function estimateLabel(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** "1:05:09" or "5:09": a running timer's elapsed time. */
export function clockLabel(millis: number): string {
  const seconds = Math.floor(Math.max(0, millis) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes}:${rest}` : `${Number(minutes)}:${rest}`;
}

/** "00:24:18": the large clock on Home. */
export function wideClock(millis: number): string {
  const seconds = Math.floor(Math.max(0, millis) / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

/** Hours with one decimal for a report cell: "1.5". */
export function hoursLabel(millis: number): string {
  return (Math.round(Math.max(0, millis) / 360_000) / 10).toFixed(1);
}

/** A timestamp as the value of a `datetime-local` input: local `YYYY-MM-DDTHH:MM`. */
export function inputTime(millis: number): string {
  return localDateTime(new Date(millis)).slice(0, 16);
}

/** A `datetime-local` value back to milliseconds, or `null` when it is empty or unreadable. */
export function readInputTime(value: string): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/** The running timer of a task (paused or not), if any. */
export function runningEntry(entries: TimeEntry[], taskId: string): TimeEntry | undefined {
  let running = runningBySnapshot.get(entries);
  if (!running) {
    running = new Map();
    for (const entry of entries) {
      if (entry.endedAt === null && !running.has(entry.taskId)) running.set(entry.taskId, entry);
    }
    runningBySnapshot.set(entries, running);
  }
  return running.get(taskId);
}

const runningBySnapshot = new WeakMap<TimeEntry[], Map<string, TimeEntry>>();

/** A task's timer state, for menus and buttons. */
export type TimerState = "idle" | "running" | "paused";

export function timerState(entries: TimeEntry[], taskId: string): TimerState {
  const entry = runningEntry(entries, taskId);
  if (!entry) return "idle";
  return entry.pausedAt === null ? "running" : "paused";
}

export const PERIODS: readonly { value: TimePeriod; label: string }[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
];

export const GROUPS: readonly { value: TimeGroup; label: string }[] = [
  { value: "task", label: "Task" },
  { value: "project", label: "Project" },
  { value: "label", label: "Label" },
];

/** `taskies-time-2026-12-01-to-2026-12-31.csv`, or one date for a single day. */
export function csvName(from: string, to: string): string {
  return from === to ? `taskies-time-${from}.csv` : `taskies-time-${from}-to-${to}.csv`;
}

/** The date one day, week or month before or after `date`. */
export function shift(period: TimePeriod, date: string, direction: -1 | 1): string {
  if (period === "day") return addDays(date, direction);
  if (period === "week") return addDays(date, 7 * direction);
  return addMonths(date, direction);
}

/** "Today", "30 Nov to 6 Dec 2026" or "December 2026". */
export function rangeTitle(
  period: TimePeriod,
  anchor: string,
  range: DateRange,
  today: string
): string {
  if (period === "day") return dayHeading(anchor, today);
  return periodTitle(period, anchor, range);
}
