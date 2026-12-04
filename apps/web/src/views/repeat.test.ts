import { beforeAll, describe, expect, test } from "@rstest/core";
import { parseRrule, recurrencePresets } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { monthlyChoices, toForm, toRecurrence, weekday } from "@web/views/repeat";

beforeAll(loadTestDomain);

const DUE = "2026-12-04";

describe("repeat form", () => {
  test("weekly on chosen days, from the due date", () => {
    const form = { ...toForm(null, DUE), weekdays: ["TH", "MO"] };
    expect(toRecurrence(form, DUE)).toEqual({
      rule: "FREQ=WEEKLY;BYDAY=MO,TH",
      fromCompletion: false,
    });
  });

  test("every 4 weeks after completion leaves out the due date's own weekday", () => {
    const form = { ...toForm(null, DUE), interval: 4, fromCompletion: true };
    expect(weekday(DUE)).toBe("FR");
    expect(toRecurrence(form, DUE)).toEqual({
      rule: "FREQ=WEEKLY;INTERVAL=4",
      fromCompletion: true,
    });
  });

  test("ends on a date or after a count, and the domain accepts the rule", () => {
    const until = {
      ...toForm(null, DUE),
      frequency: "DAILY" as const,
      ends: "until" as const,
      until: "2027-01-31",
    };
    const rule = toRecurrence(until, DUE).rule;
    expect(rule).toBe("FREQ=DAILY;UNTIL=20270131");
    expect(parseRrule(rule).rule).toBe(rule);
    const count = {
      ...toForm(null, DUE),
      frequency: "MONTHLY" as const,
      ends: "count" as const,
      count: 3,
      monthly: "BYDAY=1FR",
    };
    expect(parseRrule(toRecurrence(count, DUE).rule).rule).toBe("FREQ=MONTHLY;COUNT=3;BYDAY=1FR");
  });

  test("reads a stored rule back into the fields", () => {
    const form = toForm(
      { rule: "FREQ=MONTHLY;UNTIL=20270601;INTERVAL=2;BYMONTHDAY=-1", fromCompletion: false },
      DUE
    );
    expect(form).toMatchObject({
      frequency: "MONTHLY",
      interval: 2,
      monthly: "BYMONTHDAY=-1",
      ends: "until",
      until: "2027-06-01",
    });
    expect(
      toForm({ rule: "FREQ=WEEKLY;BYDAY=MO,TH", fromCompletion: false }, DUE).weekdays
    ).toEqual(["MO", "TH"]);
  });

  test("monthly choices come from the presets", () => {
    const choices = monthlyChoices(recurrencePresets({ date: "2026-12-31", time: null }));
    expect(choices.map((choice) => choice.value)).toEqual([
      "BYMONTHDAY=31",
      "BYDAY=-1TH",
      "BYMONTHDAY=-1",
    ]);
    expect(choices[2]?.label).toBe("on the last day");
  });
});
