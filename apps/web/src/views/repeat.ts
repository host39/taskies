// The custom repeat dialog's fields and the RRULE they write. The rule is only assembled here;
// the domain (`parseRrule`, `setRecurrence`) checks it, puts it in canonical form, and decides
// every date.

import type { Preset, Recurrence } from "@taskies/wasm";

export type Frequency = "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

export type Ends = "never" | "until" | "count";

export type RepeatForm = {
  frequency: Frequency;
  interval: number;
  /** Weekly: the chosen weekdays (`MO` to `SU`). */
  weekdays: string[];
  /** Monthly: the preset's day part (`""` for the same day, `BYDAY=1FR`, `BYMONTHDAY=-1`). */
  monthly: string;
  ends: Ends;
  /** `YYYY-MM-DD` when `ends` is `until`. */
  until: string;
  count: number;
  fromCompletion: boolean;
};

export const FREQUENCIES: readonly { value: Frequency; one: string; many: string }[] = [
  { value: "MINUTELY", one: "minute", many: "minutes" },
  { value: "HOURLY", one: "hour", many: "hours" },
  { value: "DAILY", one: "day", many: "days" },
  { value: "WEEKLY", one: "week", many: "weeks" },
  { value: "MONTHLY", one: "month", many: "months" },
  { value: "YEARLY", one: "year", many: "years" },
];

export const WEEKDAYS: readonly { code: string; short: string; name: string }[] = [
  { code: "MO", short: "M", name: "Monday" },
  { code: "TU", short: "T", name: "Tuesday" },
  { code: "WE", short: "W", name: "Wednesday" },
  { code: "TH", short: "T", name: "Thursday" },
  { code: "FR", short: "F", name: "Friday" },
  { code: "SA", short: "S", name: "Saturday" },
  { code: "SU", short: "S", name: "Sunday" },
];

const CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** The weekday code (`MO`) of a `YYYY-MM-DD` date. */
export function weekday(date: string): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return CODES[new Date(year, month - 1, day, 12).getDay()] ?? "MO";
}

function parts(rule: string): Map<string, string> {
  return new Map(
    rule
      .split(";")
      .map((part) => part.split("=") as [string, string | undefined])
      .filter((pair): pair is [string, string] => pair[1] !== undefined)
      .map(([key, value]) => [key.toUpperCase(), value])
  );
}

function isFrequency(value: string | undefined): value is Frequency {
  return FREQUENCIES.some((item) => item.value === value);
}

/** `YYYYMMDD[THHMMSS]` as `YYYY-MM-DD`. */
function untilDate(until: string | undefined): string {
  return until ? `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}` : "";
}

function ending(rule: Map<string, string>): Ends {
  if (rule.has("UNTIL")) return "until";
  return rule.has("COUNT") ? "count" : "never";
}

/** The monthly day part of a rule: `BYDAY=1FR`, `BYMONTHDAY=-1`, or `""` for the same day. */
function monthDay(rule: Map<string, string>): string {
  const byDay = rule.get("BYDAY");
  if (byDay) return `BYDAY=${byDay}`;
  const byMonthDay = rule.get("BYMONTHDAY");
  return byMonthDay ? `BYMONTHDAY=${byMonthDay}` : "";
}

/** The dialog's fields for a recurrence (or a fresh weekly one), for a task due on `due`. */
export function toForm(recurrence: Recurrence | null, due: string): RepeatForm {
  const rule = parts(recurrence?.rule ?? "FREQ=WEEKLY");
  const named = rule.get("FREQ");
  const frequency = isFrequency(named) ? named : "WEEKLY";
  const byDay = rule.get("BYDAY");
  return {
    frequency,
    interval: Number(rule.get("INTERVAL") ?? 1) || 1,
    weekdays: frequency === "WEEKLY" && byDay ? byDay.split(",") : [weekday(due)],
    monthly: frequency === "MONTHLY" ? monthDay(rule) : "",
    ends: ending(rule),
    until: untilDate(rule.get("UNTIL")),
    count: Number(rule.get("COUNT") ?? 10) || 10,
    fromCompletion: recurrence?.fromCompletion ?? false,
  };
}

function writeDays(form: RepeatForm, due: string, previous: Map<string, string>, rule: string[]) {
  if (form.frequency === "WEEKLY") {
    const original = previous.get("BYDAY");
    const days = WEEKDAYS.map((day) => day.code).filter((code) => form.weekdays.includes(code));
    if (original && original === days.join(",")) rule.push(`BYDAY=${original}`);
    else if (days.length && !(days.length === 1 && days[0] === weekday(due))) {
      rule.push(`BYDAY=${days.join(",")}`);
    }
  } else if (form.frequency === "MONTHLY") {
    if (form.monthly !== monthDay(previous)) {
      if (form.monthly) rule.push(form.monthly);
      return;
    }
    const byMonthDay = previous.get("BYMONTHDAY");
    const byDay = previous.get("BYDAY");
    if (byMonthDay) rule.push(`BYMONTHDAY=${byMonthDay}`);
    if (byDay) rule.push(`BYDAY=${byDay}`);
  } else {
    const byDay = previous.get("BYDAY");
    if (byDay) rule.push(`BYDAY=${byDay}`);
  }
}

/** The recurrence the fields describe, including imported parts absent from the form. */
export function toRecurrence(
  form: RepeatForm,
  due: string,
  original: Recurrence | null = null
): Recurrence {
  const existing = parts(original?.rule ?? "");
  const previous = existing.get("FREQ") === form.frequency ? existing : new Map<string, string>();
  const rule = [`FREQ=${form.frequency}`];
  const weekStart = previous.get("WKST");
  if (weekStart) rule.push(`WKST=${weekStart}`);
  if (form.ends === "until" && form.until) {
    const time = existing.get("UNTIL")?.slice(8) ?? "";
    rule.push(`UNTIL=${form.until.replaceAll("-", "")}${time}`);
  }
  if (form.ends === "count") rule.push(`COUNT=${Math.max(1, Math.floor(form.count))}`);
  if (form.interval > 1) rule.push(`INTERVAL=${Math.floor(form.interval)}`);
  writeDays(form, due, previous, rule);
  return { rule: rule.join(";"), fromCompletion: form.fromCompletion };
}

/** The monthly choices of the presets: "on day 4", "on the first Friday", "on the last day". */
export function monthlyChoices(presets: Preset[]): { value: string; label: string }[] {
  return presets
    .filter((preset) => preset.recurrence.rule.startsWith("FREQ=MONTHLY"))
    .map((preset) => ({
      value: preset.recurrence.rule.split(";").slice(1).join(";"),
      label: preset.label.replace(/^Every month /, ""),
    }));
}
