import { describe, expect, test } from "@rstest/core";
import type { Task } from "@taskies/wasm";
import { hideLater, startsLater } from "@web/views/start";

const TODAY = "2026-12-04";

function task(id: string, start: string | null, done = false): Task {
  return {
    id,
    projectId: "inbox",
    sectionId: null,
    parentId: null,
    title: id,
    notes: "",
    due: null,
    start: start ? { date: start, time: null } : null,
    priority: 4,
    labels: [],
    completedAt: done ? 1 : null,
    order: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("start dates", () => {
  test("only open tasks starting after today wait", () => {
    expect(startsLater(task("a", "2026-12-05"), TODAY)).toBe(true);
    expect(startsLater(task("b", TODAY), TODAY)).toBe(false);
    expect(startsLater(task("c", null), TODAY)).toBe(false);
    expect(startsLater(task("d", "2026-12-09", true), TODAY)).toBe(false);
  });

  test("hidden unless the list shows them", () => {
    const tasks = [task("now", null), task("later", "2027-01-01")];
    expect(hideLater(tasks, TODAY, false).map((item) => item.id)).toEqual(["now"]);
    expect(hideLater(tasks, TODAY, true)).toHaveLength(2);
  });
});
