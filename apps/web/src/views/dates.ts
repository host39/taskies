// Date text for the views: the local date, day headings, and due labels. Which tasks belong to a
// view is the domain's job (`selectView`); this module only turns floating `YYYY-MM-DD` dates
// into words.

import type { Due } from "@taskies/wasm";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `date` as a local `YYYY-MM-DD`. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `date` as a local `YYYY-MM-DDTHH:MM:SS` wall-clock time. */
export function localDateTime(date: Date): string {
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${localDate(date)}T${clock}`;
}

/** A due date and optional time, with no offset. */
export function dueDateTime(due: Due): string {
  return due.time ? `${due.date}T${due.time}` : due.date;
}

/** The parts of a `YYYY-MM-DD` date, read at local noon so no time zone shifts the day. */
function parse(date: string): Date {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const result = new Date(0);
  result.setHours(12, 0, 0, 0);
  result.setFullYear(year, month - 1, day);
  return result;
}

/** `date` moved by `days` (negative goes back). */
export function addDays(date: string, days: number): string {
  const moved = parse(date);
  moved.setDate(moved.getDate() + days);
  return localDate(moved);
}

/** Whole days from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((parse(to).getTime() - parse(from).getTime()) / 86_400_000);
}

/** "Mon 7 Dec", with the year when no reference date is supplied or the years differ. */
export function shortDate(date: string, today?: string): string {
  const day = parse(date);
  const text = `${WEEKDAYS[day.getDay()]} ${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return date.slice(0, 4) === today?.slice(0, 4) ? text : `${text} ${day.getFullYear()}`;
}

/** The undo label after a recurring task moved to its next date: "Rescheduled to Mon 7 Dec". */
export function rescheduledLabel(due: Due, today: string): string {
  const time = due.time ? ` ${shortTime(due.time)}` : "";
  return `Rescheduled to ${shortDate(due.date, today)}${time}`;
}

/** "7 Dec", with the year when it is not `today`'s. */
export function dayMonth(date: string, today: string): string {
  const day = parse(date);
  const text = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return date.slice(0, 4) === today.slice(0, 4) ? text : `${text} ${day.getFullYear()}`;
}

/** A day heading in Upcoming: "Today", "Tomorrow", or "Mon 7 Dec". */
export function dayHeading(date: string, today: string): string {
  const offset = daysBetween(today, date);
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  return shortDate(date, today);
}

/** `HH:MM:SS` as `HH:MM`. */
export function shortTime(time: string): string {
  return time.slice(0, 5);
}

/**
 * The label of a due date in a task row: "Today", "Tomorrow", "Yesterday", the weekday within the
 * coming week, else "7 Dec"; with the time when there is one ("Today 09:00").
 */
export function dueLabel(due: Due, today: string): string {
  const offset = daysBetween(today, due.date);
  let text: string;
  if (offset === 0) text = "Today";
  else if (offset === 1) text = "Tomorrow";
  else if (offset === -1) text = "Yesterday";
  else if (offset > 1 && offset < 7) text = WEEKDAYS[parse(due.date).getDay()] ?? due.date;
  else text = dayMonth(due.date, today);
  return due.time ? `${text} ${shortTime(due.time)}` : text;
}

/** `date` as a local `HH:MM:SS` wall-clock time. */
export function localTime(date: Date): string {
  return localDateTime(date).slice(11);
}

/** The local offset from UTC in minutes (east is positive). */
export function utcOffset(date: Date): number {
  return -date.getTimezoneOffset();
}

/** How long ago a moment was: "Just Now", "4 Min Ago", "2 Hours Ago", "3 Days Ago". */
export function agoLabel(then: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000);
  if (minutes < 1) return "Just Now";
  if (minutes < 60) return `${minutes} Min Ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 Hour Ago" : `${hours} Hours Ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 Day Ago" : `${days} Days Ago`;
}

/** "Wednesday, 16 December". */
export function longDate(date: string): string {
  return parse(date).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}
