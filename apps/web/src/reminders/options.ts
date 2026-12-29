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

/** Compare the domain’s local windows using this device's clock at daylight-saving boundaries. */
export function isQuiet(now: number, options: ReminderOptions): boolean {
  if (!options.quietHours) return false;
  const yesterday = localDateTime(new Date(now - 86_400_000));
  const tomorrow = localDateTime(new Date(now + 86_400_000));
  return quietWindows(yesterday, tomorrow, options).some(
    ({ start, end }) => Date.parse(start) <= now && now < Date.parse(end)
  );
}
