import { describe, expect, test } from "@rstest/core";
import type { Alarm, Task } from "@taskies/wasm";
import { alarmId, rings, toQueued, toScheduled, wallClock } from "@web/reminders/mobile";

const alarm = (taskId: string, at: string, mode: Alarm["mode"] = "once"): Alarm => ({
  taskId,
  at,
  reason: { kind: "due" },
  mode,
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

  test("gives each iOS repeat its own id", () => {
    const one = alarm("task-1", "2026-12-10T09:30:00", "nonstop");
    const ids = new Set([0, 1, 2].map((repeat) => alarmId(one, repeat)));
    expect(ids.size).toBe(3);
    expect(alarmId(one, 0)).toBe(alarmId(one));
  });

  test("rings once, five times, or ten times a minute apart on iOS", () => {
    expect(rings(alarm("t", "2026-12-10T09:30:00"))).toHaveLength(1);
    const five = rings(alarm("t", "2026-12-10T09:30:00", "fiveTimes"));
    expect(five).toHaveLength(5);
    expect((five[4]?.getTime() ?? 0) - (five[0]?.getTime() ?? 0)).toBe(4 * 60_000);
    expect(rings(alarm("t", "2026-12-10T09:30:00", "nonstop"))).toHaveLength(10);
  });

  test("hands Android the alarms of known tasks with their ring mode", () => {
    const task = { id: "task-1", title: "Pills" } as Task;
    const scheduled = toScheduled(
      [alarm("task-1", "2026-12-10T09:30:00", "nonstop"), alarm("gone", "2026-12-10T09:30:00")],
      new Map([[task.id, task]])
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ taskId: "task-1", title: "Pills", mode: "nonstop" });
    expect(scheduled[0]?.at).toBe(wallClock("2026-12-10T09:30:00").getTime());
  });

  test("keeps only queued actions it understands", () => {
    expect(
      toQueued([
        { taskId: "a", action: "snooze", at: 1 },
        { taskId: "b", action: "explode", at: 2 },
        { taskId: 3, action: "complete", at: 3 },
        null,
      ])
    ).toEqual([{ taskId: "a", action: "snooze", at: 1 }]);
    expect(toQueued("nope")).toEqual([]);
  });
});
