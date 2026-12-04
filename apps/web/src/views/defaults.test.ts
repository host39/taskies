import { describe, expect, test } from "@rstest/core";
import {
  describeDue,
  describeReminder,
  describeReminders,
  describeStart,
  describeTime,
  inherited,
  sameReminder,
  splitMinutes,
  toDue,
  toStart,
} from "@web/views/defaults";

describe("defaults words", () => {
  test("due and start choices read back as words", () => {
    expect(describeDue({ kind: "tomorrow" })).toBe("Tomorrow");
    expect(describeDue({ kind: "inDays", days: 3 })).toBe("In 3 days");
    expect(describeDue({ kind: "inDays", days: 1 })).toBe("In 1 day");
    expect(describeStart({ kind: "beforeDue", days: 7 })).toBe("7 days before due");
    expect(describeStart({ kind: "dueTime" })).toBe("Due date and time");
    expect(describeTime({ kind: "at", time: "09:30:00" })).toBe("09:30");
    expect(describeTime({ kind: "none" })).toBe("No time");
  });

  test("choices with a number keep it, others drop it", () => {
    expect(toDue("inDays", 4.7)).toEqual({ kind: "inDays", days: 4 });
    expect(toDue("today", 4)).toEqual({ kind: "today" });
    expect(toStart("beforeDue", -2)).toEqual({ kind: "beforeDue", days: 0 });
    expect(toStart("dueDate", 2)).toEqual({ kind: "dueDate" });
  });

  test("reminders read in the largest whole unit", () => {
    expect(splitMinutes(90)).toEqual({ amount: 90, unit: 1 });
    expect(splitMinutes(120)).toEqual({ amount: 2, unit: 60 });
    expect(splitMinutes(2880)).toEqual({ amount: 2, unit: 1440 });
    expect(describeReminder({ kind: "beforeDue", minutes: 60 })).toBe("1 hour before due");
    expect(describeReminders([])).toBe("No reminders");
    expect(describeReminders([{ kind: "atDue" }, { kind: "overdue" }])).toBe(
      "When due, When overdue"
    );
    expect(sameReminder({ kind: "beforeDue", minutes: 5 }, { kind: "beforeDue", minutes: 5 })).toBe(
      true
    );
    expect(sameReminder({ kind: "beforeDue", minutes: 5 }, { kind: "beforeDue", minutes: 6 })).toBe(
      false
    );
  });

  test("inherited values take the nearest level and add up labels", () => {
    const result = inherited([
      { priority: 1, labels: ["b"] },
      { priority: 3, due: { kind: "today" }, labels: ["a", "b"] },
    ]);
    expect(result.priority).toBe(1);
    expect(result.due).toEqual({ kind: "today" });
    expect(result.labels).toEqual(["b", "a"]);
  });
});
