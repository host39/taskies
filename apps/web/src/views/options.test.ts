import { describe, expect, test } from "@rstest/core";
import { defaultOptions, isManual, sortHint, viewKind, withCompleted } from "@web/views/options";

describe("view options", () => {
  test("defaults: projects nest, the Completed view sorts by change", () => {
    expect(viewKind("project:abc")).toBe("project");
    expect(defaultOptions("project:abc").flat).toBe(false);
    expect(defaultOptions("inbox").flat).toBe(false);
    expect(defaultOptions("filter:1").flat).toBe(true);
    expect(defaultOptions("completed").sort).toEqual([{ key: "modified", descending: true }]);
    expect(isManual(defaultOptions("today"))).toBe(true);
  });

  test("a sorted or grouped list says drag is off", () => {
    const options = defaultOptions("project:1");
    expect(sortHint(options)).toBeNull();
    expect(sortHint({ ...options, sort: [{ key: "due" }] })).toBe(
      "Sorted by due date, drag is off"
    );
    expect(sortHint({ ...options, group: "priority" })).toBe("Grouped by priority, drag is off");
    expect(sortHint({ ...options, sort: [{ key: "title" }], group: "label" })).toBe(
      "Sorted by name and grouped by label, drag is off"
    );
  });

  test("showing completed tasks names completed in every query", () => {
    const filters = [{ kind: "today" } as const];
    expect(withCompleted(filters, false)).toBe(filters);
    expect(withCompleted(filters, true)).toEqual([
      {
        kind: "and",
        filters: [
          { kind: "today" },
          { kind: "or", filters: [{ kind: "open" }, { kind: "completed" }] },
        ],
      },
    ]);
  });
});
