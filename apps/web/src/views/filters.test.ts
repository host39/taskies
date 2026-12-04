import { beforeAll, describe, expect, test } from "@rstest/core";
import { createFilter, createProject, createTask, type SavedFilter } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { filterCount, filterInput, orderedFilters, runOptions } from "@web/views/filters";

beforeAll(loadTestDomain);

function saved(id: string, order: number, favorite = false): SavedFilter {
  return createFilter({ name: id, query: "today", favorite, order }, id, 1);
}

describe("saved filters", () => {
  test("favourites come first, each group in order", () => {
    const list = [saved("a", 0), saved("b", 1, true), saved("c", 2), saved("d", 0, true)];
    expect(orderedFilters(list).map((filter) => filter.id)).toEqual(["d", "b", "a", "c"]);
  });

  test("an input keeps every field and applies the patch", () => {
    const filter = saved("a", 3, true);
    expect(filterInput(filter, { order: 7 })).toMatchObject({
      name: "a",
      query: "today",
      favorite: true,
      order: 7,
    });
  });

  test("counts the tasks across all lists once; a broken query counts none", () => {
    const inbox = createProject({ name: "Inbox", order: 0 }, "inbox", 1);
    const task = (id: string, priority: number) =>
      createTask(
        { projectId: "inbox", title: id, notes: "", due: null, priority, order: 0 },
        id,
        1
      );
    const data = {
      projects: [inbox],
      sections: [],
      labels: [],
      tasks: [task("a", 1), task("b", 2), task("c", 4)],
    };
    const options = runOptions("2026-12-04");
    expect(filterCount("p1 | p2, p1", data, options)).toBe(2);
    expect(filterCount("p1 &", data, options)).toBe(0);
  });
});
