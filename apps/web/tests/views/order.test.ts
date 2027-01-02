import { beforeAll, describe, expect, test } from "@rstest/core";
import { createProject, createTask, placeTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import {
  dropInSection,
  dropOnProject,
  dropOnTask,
  dropProject,
  indent,
  lastProject,
  orderNear,
  outdent,
} from "@web/views/order";

beforeAll(loadTestDomain);

function task(id: string, order: number, extra: Partial<Task> = {}): Task {
  return {
    ...createTask({ projectId: "p", title: id, notes: "", due: null, order }, id, 1),
    ...extra,
  };
}

describe("orderNear", () => {
  const list = [
    { id: "a", order: 0 },
    { id: "b", order: 1 },
    { id: "c", order: 2 },
  ];
  test("puts an item between its new neighbours", () => {
    expect(orderNear(list, "a", "b", true)).toBe(1.5);
    expect(orderNear(list, "c", "b", false)).toBe(0.5);
    expect(orderNear(list, "c", "a", false)).toBe(-1);
    expect(orderNear(list, "a", "c", true)).toBe(3);
  });
});

describe("dropping tasks", () => {
  test("on a row: the target's level and a place next to it", () => {
    const tasks = [
      task("a", 0),
      task("b", 1),
      task("s", 0, { sectionId: "s1" }),
      task("s1x", 0, { sectionId: "s1", parentId: "s" }),
    ];
    const besideSubtask = dropOnTask(tasks, "a", "s1x", true);
    const beforeTask = dropOnTask(tasks, "b", "a", false);
    if (!besideSubtask || !beforeTask) throw new Error("Missing task drop");
    expect(placeTask(tasks, "a", besideSubtask, 2)[0]).toMatchObject({
      projectId: "p",
      sectionId: "s1",
      parentId: "s",
      order: 1,
    });
    expect(placeTask(tasks, "b", beforeTask, 2)[0]).toMatchObject({
      projectId: "p",
      sectionId: null,
      parentId: null,
      order: -1,
    });
    expect(dropOnTask(tasks, "a", "a", true)).toBeNull();
  });

  test("on a section header: the top of the section; on a project: the end", () => {
    const tasks = [task("a", 0), task("s", 4, { sectionId: "s1" })];
    expect(dropInSection(tasks, "a", "p", "s1").order).toBe(3);
    expect(dropInSection(tasks, "a", "p", "s1").sectionId).toBe("s1");
    expect(dropOnProject(tasks, "s", "p")).toEqual({
      projectId: "p",
      sectionId: undefined,
      parentId: undefined,
      order: 1,
    });
  });
});

describe("indent and outdent", () => {
  test("indent makes a task the last subtask of the open task above", () => {
    const tasks = [
      task("a", 0),
      task("a1", 0, { parentId: "a" }),
      task("done", 1, { completedAt: 5 }),
      task("b", 2),
    ];
    expect(indent(tasks, "b")).toEqual({
      projectId: "p",
      sectionId: undefined,
      parentId: "a",
      order: 1,
    });
    expect(indent(tasks, "a")).toBeNull();
  });

  test("completed tasks can indent under a completed sibling in their own section", () => {
    const tasks = [
      task("loose", 0),
      task("section-first", 1, { sectionId: "section", completedAt: 1 }),
      task("section-next", 2, { sectionId: "section", completedAt: 2 }),
    ];

    expect(indent(tasks, "section-first")).toBeNull();
    expect(indent(tasks, "section-next")).toMatchObject({
      sectionId: "section",
      parentId: "section-first",
    });
  });

  test("outdent puts a subtask right after its parent", () => {
    const tasks = [task("a", 0), task("a1", 0, { parentId: "a" }), task("b", 1)];
    expect(outdent(tasks, "a1")).toEqual({
      projectId: "p",
      sectionId: undefined,
      parentId: undefined,
      order: 0.5,
    });
    expect(outdent(tasks, "a")).toBeNull();
  });
});

describe("dropping projects", () => {
  test("next to the target, under the target's parent", () => {
    const projects = [
      createProject({ name: "A", order: 0 }, "a", 1),
      createProject({ name: "B", order: 1 }, "b", 1),
      createProject({ name: "A1", parentId: "a", order: 0 }, "a1", 1),
    ];
    expect(dropProject(projects, "b", "a1", true)).toEqual({ parentId: "a", order: 1 });
    expect(dropProject(projects, "a1", "a", false)).toEqual({ parentId: null, order: -1 });
    expect(lastProject(projects, "a1", null)).toBe(2);
  });
});
