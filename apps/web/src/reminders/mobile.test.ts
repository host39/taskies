import { describe, expect, test } from "@rstest/core";
import type { Alarm } from "@taskies/wasm";
import { alarmId, wallClock } from "@web/reminders/mobile";

const alarm = (taskId: string, at: string): Alarm => ({
  taskId,
  at,
  reason: { kind: "due" },
  mode: "once",
});

describe("mobile scheduling", () => {
  test("reads a floating wall-clock time as local time", () => {
    const date = wallClock("2026-12-10T09:30:15");
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 11, 10]);
    expect([date.getHours(), date.getMinutes(), date.getSeconds()]).toEqual([9, 30, 15]);
  });

  test("gives an alarm the same positive 32-bit id every time", () => {
    const one = alarmId(alarm("task-1", "2026-12-10T09:30:00"));
    expect(one).toBe(alarmId(alarm("task-1", "2026-12-10T09:30:00")));
    expect(one).not.toBe(alarmId(alarm("task-1", "2026-12-11T09:30:00")));
    expect(one).toBeGreaterThanOrEqual(0);
    expect(one).toBeLessThanOrEqual(0x7fffffff);
  });
});
