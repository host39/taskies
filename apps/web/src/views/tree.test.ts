import { beforeAll, describe, expect, test } from "@rstest/core";
import { createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { buildTree, descendants, flatten, progress } from "@web/views/tree";

beforeAll(loadTestDomain);

function task(id: string, parentId?: string, done = false): Task {
  const created = createTask(
    { projectId: "inbox", parentId, title: id, notes: "", due: null, order: 0 },
    id,
    1
  );
  return done ? { ...created, completedAt: 2 } : created;
}

describe("tree", () => {
  test("nests subtasks under their parents in list order", () => {
    const tasks = [task("a"), task("a1", "a"), task("b"), task("a2", "a"), task("a1x", "a1")];
    const rows = flatten(buildTree(tasks));
    expect(rows.map((row) => [row.task.id, row.depth, row.children])).toEqual([
      ["a", 0, 2],
      ["a1", 1, 1],
      ["a1x", 2, 0],
      ["a2", 1, 0],
      ["b", 0, 0],
    ]);
  });

  test("a task whose parent is not listed shows at the top level", () => {
    const rows = flatten(buildTree([task("child", "missing")]));
    expect(rows.map((row) => [row.task.id, row.depth])).toEqual([["child", 0]]);
  });

  test("collapsed tasks hide their children; hidden tasks hide with theirs", () => {
    const nodes = buildTree([task("a"), task("a1", "a"), task("b"), task("b1", "b")]);
    expect(flatten(nodes, new Set(["a"])).map((row) => row.task.id)).toEqual(["a", "b", "b1"]);
    expect(flatten(nodes, new Set(), new Set(["b"])).map((row) => row.task.id)).toEqual([
      "a",
      "a1",
    ]);
  });

  test("descendants walks every level", () => {
    const tasks = [task("a"), task("a1", "a"), task("a1x", "a1"), task("b")];
    expect(descendants(tasks, "a")).toEqual(["a1", "a1x"]);
    expect(descendants(tasks, "b")).toEqual([]);
  });

  test("progress counts direct subtasks", () => {
    const tasks = [task("a"), task("a1", "a", true), task("a2", "a"), task("a1x", "a1")];
    expect(progress(tasks, "a")).toEqual({ done: 1, total: 2 });
    expect(progress(tasks, "a2")).toEqual({ done: 0, total: 0 });
  });
});
