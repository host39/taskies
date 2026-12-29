import { quietWindows, type ReminderOptions } from "@taskies/wasm";
import type { Settings } from "@web/store/types";
import { localDateTime } from "@web/views/dates";

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

/** Select and validate reminder preferences read from the workspace. */
export function reminderOptions(settings?: Settings): ReminderOptions {
  const time = settings?.reminderTime;
  const hours = settings?.quietHours;
  const quietHours =
    hours &&
    typeof hours.start === "string" &&
    typeof hours.end === "string" &&
    clock.test(hours.start) &&
    clock.test(hours.end) &&
    hours.start !== hours.end
      ? { start: hours.start, end: hours.end }
      : undefined;
  return {
    ...(typeof time === "string" && time && { time }),
    ...(quietHours && { quietHours }),
  };
}

/** A missing or malformed setting leaves the optional summary off. */
export function summaryTime(settings?: Settings): string | undefined {
  const time = settings?.dailySummaryTime;
  return typeof time === "string" && clock.test(time) ? time : undefined;
}

/** Resolve the domain's civil boundaries on this device, including daylight-saving changes. */
export function quietEnd(now: number, options: ReminderOptions): number | undefined {
  if (!options.quietHours) return;
  const yesterday = localDateTime(new Date(now - 86_400_000));
  const tomorrow = localDateTime(new Date(now + 86_400_000));
  let end: number | undefined;
  for (const window of quietWindows(yesterday, tomorrow, options)) {
    const until = Date.parse(window.end);
    if (Date.parse(window.start) <= now && now < until) end = Math.max(end ?? until, until);
  }
  return end;
}

export function isQuiet(now: number, options: ReminderOptions): boolean {
  return quietEnd(now, options) !== undefined;
}
