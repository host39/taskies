import { beforeAll, describe, expect, test } from "@rstest/core";
import { createLabel, createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { labelCounts, pickLabels, searchLabels, withLabel } from "@web/views/labels";

beforeAll(loadTestDomain);

function task(id: string, labels: string[], done = false): Task {
  const created = createTask(
    { projectId: "p", title: id, notes: "", due: null, labels, order: 0 },
    id,
    1
  );
  return done ? { ...created, completedAt: 2 } : created;
}

describe("labels", () => {
  test("withLabel lists open tasks, then completed ones when asked", () => {
    const tasks = [task("done", ["home"], true), task("a", ["home", "work"]), task("b", ["work"])];
    expect(withLabel(tasks, "home").map((t) => t.id)).toEqual(["a"]);
    expect(withLabel(tasks, "home", true).map((t) => t.id)).toEqual(["a", "done"]);
  });

  test("labelCounts counts open tasks only", () => {
    const counts = labelCounts([task("a", ["x"]), task("b", ["x", "y"]), task("c", ["y"], true)]);
    expect([...counts]).toEqual([
      ["x", 2],
      ["y", 1],
    ]);
  });

  test("searchLabels matches ignoring case and offers to create a new name", () => {
    const labels = [
      createLabel({ name: "Errands", order: 0 }, "e", 1),
      createLabel({ name: "work", order: 1 }, "w", 1),
    ];
    expect(searchLabels(labels, "")).toEqual({ found: labels, create: false });
    expect(searchLabels(labels, "ERR").found.map((l) => l.id)).toEqual(["e"]);
    expect(searchLabels(labels, "ERR").create).toBe(true);
    expect(searchLabels(labels, "Work ").create).toBe(false);
    expect(pickLabels(labels, ["w", "nope"]).map((l) => l.id)).toEqual(["w"]);
  });
});
