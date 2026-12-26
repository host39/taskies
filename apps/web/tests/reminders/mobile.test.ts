import { describe, expect, test } from "@rstest/core";
import type { Alarm, Task } from "@taskies/wasm";
import {
  alarmId,
  toQueued,
  toScheduled,
  toScheduledSnoozes,
  wallClock,
} from "@web/reminders/mobile";
import { forgetStoredSnoozes, storedSnoozes } from "@web/reminders/reminders";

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

  test("keeps the absolute deadline when the legacy wall time represents another instant", () => {
    const now = wallClock("2026-12-10T09:30:00").getTime();
    const until = "2026-12-10T11:45:00";
    const deadline = now + 15 * 60_000 + 123;
    const task = { id: "task-1", title: "Pills" } as Task;
    const tasks = new Map([[task.id, task]]);
    const [absolute] = toScheduledSnoozes([{ taskId: task.id, until, deadline }], tasks, now);
    const [legacy] = toScheduledSnoozes([{ taskId: task.id, until }], tasks, now);
    expect(absolute).toMatchObject({ at: deadline, snoozed: true, legacySnooze: false });
    expect(legacy).toMatchObject({
      at: wallClock(until).getTime(),
      snoozed: true,
      legacySnooze: true,
    });
    expect(absolute?.id).toBe(legacy?.id);
  });

  test("clears the migrated snooze without deleting a newer action", () => {
    const original = { taskId: "task-1", until: "2026-12-10T09:45:00", deadline: 100 };
    const newer = { ...original, deadline: 101 };
    const migrated = { taskId: "task-2", until: original.until };
    let raw = JSON.stringify([newer, migrated]);
    const memory = {
      getItem: () => raw,
      setItem: (_: string, value: string) => {
        raw = value;
      },
    };
    forgetStoredSnoozes(memory, [original, migrated]);
    expect(storedSnoozes(memory)).toEqual([newer]);
  });
});
