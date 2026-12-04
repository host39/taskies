import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { completeTask, createTask, loadDomain, reopenTask, updateTask } from "#ts/index";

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
