import { beforeAll, describe, expect, test } from "@rstest/core";
import { parseFilter, printFilter } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import {
  errors,
  newGroup,
  newRule,
  parseDate,
  type Query,
  retarget,
  toBuilder,
  toFilters,
} from "@web/views/builder";

beforeAll(loadTestDomain);

/** Query text through the builder and back. */
function roundTrip(query: string): string | null {
  const builder = toBuilder(parseFilter(query));
  return builder ? printFilter(toFilters(builder)) : null;
}

describe("builder", () => {
  test("simple queries survive the trip through the builder", () => {
    for (const query of [
      "today",
      "p1 & #Work",
      "today | overdue",
      "(today | overdue) & ##Work & !@home",
      "!(p1 | p2) & no date",
      "search: milk eggs, @errand & !subtask",
      "due before: +3 days & created after: 2026-12-01",
      "next 7 days & recurring & has notes",
    ]) {
      expect(roundTrip(query)).toBe(printFilter(parseFilter(query)));
    }
  });

  test("groups deeper than one level are too complex", () => {
    expect(toBuilder(parseFilter("p1 & (today | (overdue & @home))"))).toBeNull();
  });

  test("rows build the tree with NOT and groups", () => {
    const query: Query = {
      join: "and",
      items: [
        { ...newRule("project"), value: "R&D", op: "within" },
        { ...newGroup(), negate: true },
        { ...newRule("priority"), negate: true },
      ],
    };
    expect(printFilter(toFilters([query]))).toBe("##R\\&D & !(today | today) & !p1");
  });

  test("an empty builder matches everything", () => {
    expect(printFilter(toFilters([{ join: "and", items: [] }]))).toBe("all");
  });

  test("unfinished rows are reported", () => {
    const label = newRule("label");
    const date = { ...newRule("due"), op: "before", value: "soon" };
    expect(errors([{ join: "and", items: [label, date] }])).toHaveLength(2);
    expect(errors([{ join: "and", items: [newRule()] }])).toEqual([]);
  });

  test("changing a field keeps a value that still fits", () => {
    const before = { ...newRule("due"), op: "before", value: "+2 days" };
    expect(retarget(before, "created", "after").value).toBe("+2 days");
    expect(retarget(before, "priority").value).toBe("1");
  });

  test("dates read like the query language", () => {
    expect(parseDate("today")).toEqual({ kind: "relative", days: 0 });
    expect(parseDate("-3 days")).toEqual({ kind: "relative", days: -3 });
    expect(parseDate("+1 day")).toEqual({ kind: "relative", days: 1 });
    expect(parseDate("2026-12-24")).toEqual({ kind: "date", date: "2026-12-24" });
    expect(parseDate("next week")).toBeNull();
  });
});
