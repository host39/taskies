import { beforeAll, describe, expect, test } from "@rstest/core";
import { createFilter, createInbox, createProject, createSection, createTask } from "@taskies/wasm";
import type { Snapshot } from "@web/store/types";
import { loadTestDomain } from "@web/testing/domain";
import { accepts, type DragData, drop } from "@web/views/drag";

let state: Snapshot;

beforeAll(async () => {
  await loadTestDomain();
  state = {
    filters: [
      createFilter({ name: "F1", query: "p1", order: 0 }, "f1", 1),
      createFilter({ name: "F2", query: "p2", order: 1 }, "f2", 1),
      createFilter({ name: "F3", query: "p3", order: 0, favorite: true }, "f3", 1),
    ],
    views: [],
    settings: [],
    timeEntries: [],
    attachments: [],
    projects: [
      createInbox("inbox", 1),
      createProject({ name: "A", order: 0 }, "a", 1),
      createProject({ name: "B", order: 1 }, "b", 1),
    ],
    sections: [
      createSection({ projectId: "a", name: "One", order: 0 }, "one", 1),
      createSection({ projectId: "a", name: "Two", order: 1 }, "two", 1),
    ],
    labels: [],
    tasks: [
      createTask({ projectId: "a", title: "x", notes: "", due: null, order: 0 }, "x", 1),
      createTask(
        { projectId: "a", sectionId: "two", title: "y", notes: "", due: null, order: 0 },
        "y",
        1
      ),
    ],
  };
});

const task = (id: string): DragData => ({ type: "task", id, label: id });
const section = (id: string): DragData => ({ type: "section", id, projectId: "a", label: id });
const project = (id: string, inbox = false): DragData => ({
  type: "project",
  id,
  label: id,
  inbox,
});

const day = (date: string): DragData => ({ type: "day", date, label: date });

describe("drag", () => {
  test("a task dropped on a calendar day moves its due date there", () => {
    expect(accepts(task("x"), day("2026-12-09"))).toBe(true);
    expect(accepts(section("one"), day("2026-12-09"))).toBe(false);
    expect(drop(state, task("x"), day("2026-12-09"), false)).toEqual({
      kind: "due",
      id: "x",
      date: "2026-12-09",
    });
  });

  test("sections and projects only drop on their own kind; never on the Inbox", () => {
    expect(accepts(section("one"), task("x"))).toBe(false);
    expect(accepts(project("a"), project("inbox", true))).toBe(false);
    expect(accepts(task("x"), project("inbox", true))).toBe(true);
  });

  test("a task dropped on a task in another section joins that section", () => {
    expect(drop(state, task("x"), task("y"), false)).toEqual({
      kind: "task",
      id: "x",
      placement: { projectId: "a", sectionId: "two", parentId: undefined, order: -1 },
    });
  });

  test("a task dropped on a sidebar project goes to its end", () => {
    expect(drop(state, task("y"), project("b"), false)).toEqual({
      kind: "task",
      id: "y",
      placement: { projectId: "b", sectionId: undefined, parentId: undefined, order: 0 },
    });
  });

  test("sections and projects reorder", () => {
    expect(drop(state, section("one"), section("two"), true)).toEqual({
      kind: "section",
      id: "one",
      order: 2,
    });
    expect(drop(state, project("b"), project("a"), false)).toEqual({
      kind: "project",
      id: "b",
      patch: { parentId: null, order: -1 },
    });
    expect(drop(state, section("one"), section("one"), true)).toBeNull();
  });

  test("saved filters reorder among their own group; tasks never drop on them", () => {
    const filter = (id: string, favorite = false): DragData => ({
      type: "filter",
      id,
      label: id,
      favorite,
    });
    expect(drop(state, filter("f2"), filter("f1"), false)).toEqual({
      kind: "filter",
      id: "f2",
      order: -1,
    });
    expect(accepts(filter("f1"), filter("f3", true))).toBe(false);
    expect(accepts(task("x"), filter("f1"))).toBe(false);
  });
});
