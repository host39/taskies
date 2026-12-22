import { describe, expect, test } from "@rstest/core";
import type { TimeEntry } from "@taskies/wasm";
import {
  clockLabel,
  csvName,
  estimateLabel,
  hoursLabel,
  inputTime,
  rangeTitle,
  readInputTime,
  shift,
  spentLabel,
  timerState,
  wideClock,
} from "@web/views/time";

function entry(id: string, taskId: string, endedAt: number | null, pausedAt: number | null) {
  return {
    id,
    taskId,
    startedAt: 0,
    endedAt,
    pausedAt,
    pausedMs: 0,
    note: "",
    createdAt: 0,
    updatedAt: 0,
  } satisfies TimeEntry;
}

describe("time labels", () => {
  test("spent time in hours and minutes", () => {
    expect(spentLabel(0)).toBe("0m");
    expect(spentLabel(59_999)).toBe("0m");
    expect(spentLabel(45 * 60_000)).toBe("45m");
    expect(spentLabel(125 * 60_000)).toBe("2h 05m");
    expect(spentLabel(-5)).toBe("0m");
  });

  test("estimates", () => {
    expect(estimateLabel(45)).toBe("45m");
    expect(estimateLabel(120)).toBe("2h");
    expect(estimateLabel(90)).toBe("1h 30m");
  });

  test("a running timer's clock", () => {
    expect(clockLabel(0)).toBe("0:00");
    expect(clockLabel(9_000)).toBe("0:09");
    expect(clockLabel(5 * 60_000 + 9_000)).toBe("5:09");
    expect(clockLabel(3_909_000)).toBe("1:05:09");
  });

  test("hours for reports", () => {
    expect(hoursLabel(90 * 60_000)).toBe("1.5");
    expect(hoursLabel(0)).toBe("0.0");
  });

  test("datetime-local values round trip", () => {
    const time = new Date(2026, 11, 4, 9, 30).getTime();
    expect(inputTime(time)).toBe("2026-12-04T09:30");
    expect(readInputTime("2026-12-04T09:30")).toBe(time);
    expect(readInputTime("")).toBeNull();
    expect(readInputTime("soon")).toBeNull();
  });

  test("csv file names", () => {
    expect(csvName("2026-12-04", "2026-12-04")).toBe("taskies-time-2026-12-04.csv");
    expect(csvName("2026-12-01", "2026-12-31")).toBe("taskies-time-2026-12-01-to-2026-12-31.csv");
  });
});

describe("timer state", () => {
  test("idle, running or paused", () => {
    const entries = [
      entry("done", "a", 10, null),
      entry("running", "b", null, null),
      entry("paused", "c", null, 5),
    ];
    expect(timerState(entries, "a")).toBe("idle");
    expect(timerState(entries, "b")).toBe("running");
    expect(timerState(entries, "c")).toBe("paused");
    expect(timerState(entries, "missing")).toBe("idle");
  });
});

describe("report periods", () => {
  test("previous and next", () => {
    expect(shift("day", "2026-12-31", 1)).toBe("2027-01-01");
    expect(shift("week", "2026-12-04", -1)).toBe("2026-11-27");
    expect(shift("month", "2026-01-31", 1)).toMatch(/^2026-02-/);
  });

  test("titles", () => {
    const today = "2026-12-04";
    expect(rangeTitle("day", today, { from: today, to: today }, today)).toBe("Today");
    expect(rangeTitle("month", today, { from: "2026-12-01", to: "2026-12-31" }, today)).toBe(
      "December 2026"
    );
    expect(rangeTitle("week", today, { from: "2026-11-30", to: "2026-12-06" }, today)).toBe(
      "30 Nov to 6 Dec 2026"
    );
  });
});

test("the large clock always shows hours", () => {
  expect(wideClock(0)).toBe("00:00:00");
  expect(wideClock((24 * 60 + 18) * 1000)).toBe("00:24:18");
  expect(wideClock(101 * 3_600_000)).toBe("101:00:00");
});
