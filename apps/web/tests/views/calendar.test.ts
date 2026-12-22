import { describe, expect, test } from "@rstest/core";
import {
  addMonths,
  arrowTarget,
  calendarKey,
  datesIn,
  heat,
  loadView,
  minutes,
  periodTitle,
  saveView,
  step,
  toOptions,
  weekdayNames,
} from "@web/views/calendar";
import { NO_SCOPE } from "@web/views/scope";

function memory(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("calendar view state", () => {
  test("remembers the last view under a taskies key, the page's own by default", () => {
    const storage = memory();
    expect(loadView("month", storage)).toBe("month");
    expect(loadView("list", storage)).toBe("list");
    saveView("year", storage);
    expect(storage.getItem("taskies.upcoming.view")).toBe("year");
    expect(loadView("month", storage)).toBe("year");
    storage.setItem("taskies.upcoming.view", "decade");
    expect(loadView("month", storage)).toBe("month");
  });

  test("previous and next move by a week, a month or a year", () => {
    expect(step("week", "2026-12-04", 1)).toBe("2026-12-11");
    expect(step("week", "2026-12-04", -1)).toBe("2026-11-27");
    expect(step("month", "2026-12-31", 1)).toBe("2027-01-01");
    expect(step("month", "2026-01-15", -1)).toBe("2025-12-01");
    expect(step("year", "2026-12-04", 1)).toBe("2027-12-01");
    expect(addMonths("2026-12-04", 14)).toBe("2028-02-01");
  });

  test("titles each period", () => {
    const week = { from: "2026-11-30", to: "2026-12-06" };
    expect(periodTitle("week", "2026-12-04", week)).toBe("30 Nov to 6 Dec 2026");
    expect(periodTitle("week", "2026-12-30", { from: "2026-12-28", to: "2027-01-03" })).toBe(
      "28 Dec 2026 to 3 Jan 2027"
    );
    expect(periodTitle("month", "2026-12-04", week)).toBe("December 2026");
    expect(periodTitle("year", "2026-12-04", week)).toBe("2026");
  });

  test("names weekdays from the grid's first day and lists its dates", () => {
    expect(weekdayNames("2026-11-30")).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(datesIn({ from: "2026-12-30", to: "2027-01-02" })).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
  });

  test("shades days in four levels relative to the busiest", () => {
    expect(heat(0, 10)).toBe(0);
    expect(heat(1, 10)).toBe(1);
    expect(heat(5, 10)).toBe(2);
    expect(heat(10, 10)).toBe(4);
    expect(heat(3, 0)).toBe(0);
  });

  test("reads times, keys and arrows", () => {
    expect(minutes("09:30:00")).toBe(570);
    expect(calendarKey("n")).toEqual({ kind: "step", direction: 1 });
    expect(calendarKey("p")).toEqual({ kind: "step", direction: -1 });
    expect(calendarKey(".")).toEqual({ kind: "today" });
    expect(calendarKey("x")).toBeNull();
    expect(arrowTarget("ArrowDown", "2026-12-28")).toBe("2027-01-04");
    expect(arrowTarget("ArrowLeft", "2026-12-01")).toBe("2026-11-30");
    expect(arrowTarget("Enter", "2026-12-01")).toBeNull();
  });

  test("turns filters into the domain's options, sub-projects included", () => {
    expect(toOptions(NO_SCOPE)).toEqual({
      completed: false,
      projects: [],
      labels: [],
      priority: 4,
    });
    expect(
      toOptions({ completed: true, projectId: "work", labelId: "home", priority: 2 }, ["child"])
    ).toEqual({ completed: true, projects: ["work", "child"], labels: ["home"], priority: 2 });
  });
});
