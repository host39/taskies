import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  checkFilter,
  completeTask,
  createTask,
  type FilterData,
  FilterSyntaxError,
  loadDomain,
  parseFilter,
  printFilter,
  reopenTask,
  runFilter,
  searchTasks,
  type Task,
  updateTask,
} from "#ts/index";

beforeAll(async () => {
  const bytes = await readFile(new URL("../pkg/taskies_wasm_bg.wasm", import.meta.url));
  await loadDomain({ module_or_path: bytes });
});

describe("domain in WebAssembly", () => {
  test("creates, edits, completes and reopens a task", () => {
    const task = createTask(
      { projectId: "inbox", title: "  Buy milk ", notes: "", due: null, order: 1 },
      "t1",
      100
    );
    expect(task).toMatchObject({ id: "t1", title: "Buy milk", completedAt: null, createdAt: 100 });

    const dated = updateTask(task, { due: { date: "2026-12-24", time: null } }, 200);
    expect(dated.due).toEqual({ date: "2026-12-24", time: null });

    const done = completeTask(dated, 300);
    expect(done.completedAt).toBe(300);
    expect(reopenTask(done, 400).completedAt).toBeNull();
  });

  test("throws the domain's message for invalid input", () => {
    expect(() =>
      createTask({ projectId: "inbox", title: " ", notes: "", due: null, order: 0 }, "t1", 1)
    ).toThrow("title: must not be empty");
  });
});

describe("optional inputs", () => {
  test("undefined fields count as missing", () => {
    const task = createTask(
      {
        projectId: "inbox",
        title: "Task",
        notes: "",
        due: null,
        order: 0,
        labels: undefined,
        priority: undefined,
      },
      "t1",
      1
    );
    expect(task.labels).toEqual([]);
    expect(task.priority).toBe(4);
  });
});

function task(id: string, fields: Partial<Task> = {}): Task {
  return {
    id,
    projectId: "work",
    sectionId: null,
    parentId: null,
    title: id,
    notes: "",
    due: null,
    priority: 4,
    labels: [],
    completedAt: null,
    order: 0,
    createdAt: 0,
    updatedAt: 0,
    ...fields,
  };
}

const data: FilterData = {
  projects: [
    {
      id: "inbox",
      name: "Inbox",
      parentId: null,
      color: "",
      inbox: true,
      order: 0,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: "work",
      name: "Work",
      parentId: null,
      color: "",
      inbox: false,
      order: 1,
      createdAt: 0,
      updatedAt: 0,
    },
  ],
  sections: [],
  labels: [{ id: "l1", name: "Café", color: "", order: 0, createdAt: 0, updatedAt: 0 }],
  tasks: [
    task("late", { due: { date: "2026-12-03", time: null }, priority: 1 }),
    task("today", { due: { date: "2026-12-04", time: null }, priority: 2, labels: ["l1"] }),
    task("soon", { due: { date: "2026-12-09", time: null }, title: "Crème brûlée" }),
    task("inbox", { projectId: "inbox" }),
    task("done", { due: { date: "2026-12-04", time: null }, completedAt: 5 }),
  ],
};

const options = { today: "2026-12-04", now: "12:00:00", offsetMinutes: 60 };

describe("filters in WebAssembly", () => {
  test("parses and prints a query", () => {
    const filters = parseFilter("#Work & (today | overdue), p1");
    expect(filters).toHaveLength(2);
    expect(filters[1]).toEqual({ kind: "priority", level: 1 });
    expect(printFilter(filters)).toBe("#Work & (today | overdue), p1");
  });

  test("throws FilterSyntaxError with UTF-16 positions", () => {
    let caught: unknown;
    try {
      parseFilter("#Café 🎉 & due before:");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FilterSyntaxError);
    const error = caught as FilterSyntaxError;
    expect(error.message).toBe("Expected a date after due before:");
    expect([error.start, error.end]).toEqual([11, 22]);
  });

  test("runs, sorts and groups each query", () => {
    const result = runFilter(parseFilter("today | overdue, ##Work, completed"), data, {
      ...options,
      sort: [{ key: "priority", descending: true }],
      group: "due",
    });
    expect(result).toEqual([
      [
        { key: "overdue", title: "Overdue", ids: ["late"] },
        { key: "today", title: "Today", ids: ["today"] },
      ],
      [
        { key: "overdue", title: "Overdue", ids: ["late"] },
        { key: "today", title: "Today", ids: ["today"] },
        { key: "next-7-days", title: "Next 7 days", ids: ["soon"] },
      ],
      [{ key: "today", title: "Today", ids: ["done"] }],
    ]);
    const plain = runFilter(parseFilter("#inbox"), data, { ...options, sort: undefined });
    expect(plain).toEqual([[{ key: "all", title: "All", ids: ["inbox"] }]]);
  });

  test("warns about names that match nothing", () => {
    expect(checkFilter(parseFilter("#Work | #Nope & @café"), data)).toEqual([
      { kind: "project", name: "Nope", message: "No project is named Nope" },
    ]);
  });

  test("searches titles and labels without accents", () => {
    expect(searchTasks("CREME", data, options)).toEqual(["soon"]);
    expect(searchTasks("cafe", data, options)).toEqual(["today"]);
    expect(searchTasks("", data, options)).toEqual([]);
  });
});
