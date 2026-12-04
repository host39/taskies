import { beforeAll, describe, expect, test } from "@rstest/core";
import { createSection, createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { groupBySection } from "@web/views/sections";

beforeAll(loadTestDomain);

function task(id: string, sectionId?: string): Task {
  return createTask(
    { projectId: "p", sectionId, title: id, notes: "", due: null, order: 0 },
    id,
    1
  );
}

describe("groupBySection", () => {
  test("tasks without a section come first, then sections in order, empty ones too", () => {
    const later = createSection({ projectId: "p", name: "Later", order: 2 }, "later", 1);
    const now = createSection({ projectId: "p", name: "Now", order: 1 }, "now", 1);
    const empty = createSection({ projectId: "p", name: "Empty", order: 3 }, "empty", 1);
    const groups = groupBySection(
      [task("x", "later"), task("y"), task("z", "now"), task("stray", "gone")],
      [later, now, empty]
    );
    expect(
      groups.map((group) => [group.section?.id ?? null, group.tasks.map((t) => t.id)])
    ).toEqual([
      [null, ["y", "stray"]],
      ["now", ["z"]],
      ["later", ["x"]],
      ["empty", []],
    ]);
  });
});
