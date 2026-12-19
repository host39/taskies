import { describe, expect, test } from "@rstest/core";
import {
  addDays,
  dayHeading,
  daysBetween,
  dueLabel,
  localDate,
  localDateTime,
  rescheduledLabel,
  shortDate,
} from "@web/views/dates";

const TODAY = "2026-12-04"; // a Friday

describe("dates", () => {
  test("localDate pads month and day", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });

  test("addDays crosses months, years and DST changes", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(2);
  });

  test("dayHeading names today and tomorrow, then the date", () => {
    expect(dayHeading(TODAY, TODAY)).toBe("Today");
    expect(dayHeading("2026-12-05", TODAY)).toBe("Tomorrow");
    expect(dayHeading("2026-12-07", TODAY)).toBe("Mon 7 Dec");
    expect(shortDate("2027-01-04", TODAY)).toBe("Mon 4 Jan 2027");
  });

  test("dueLabel", () => {
    const label = (date: string, time: string | null = null) => dueLabel({ date, time }, TODAY);
    expect(label(TODAY)).toBe("Today");
    expect(label(TODAY, "09:30:00")).toBe("Today 09:30");
    expect(label("2026-12-05")).toBe("Tomorrow");
    expect(label("2026-12-03")).toBe("Yesterday");
    expect(label("2026-12-08")).toBe("Tue");
    expect(label("2026-12-11")).toBe("11 Dec");
    expect(label("2026-11-20")).toBe("20 Nov");
    expect(label("2027-02-01")).toBe("1 Feb 2027");
  });

  test("local wall-clock time and the rescheduled label", () => {
    expect(localDateTime(new Date(2026, 11, 4, 9, 5, 7))).toBe("2026-12-04T09:05:07");
    expect(rescheduledLabel({ date: "2026-12-07", time: null }, TODAY)).toBe(
      "Rescheduled to Mon 7 Dec"
    );
    expect(rescheduledLabel({ date: "2027-01-04", time: "09:30:00" }, TODAY)).toBe(
      "Rescheduled to Mon 4 Jan 2027 09:30"
    );
  });
});
