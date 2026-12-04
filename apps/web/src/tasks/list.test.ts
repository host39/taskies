import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { loadDomain } from "@taskies/wasm";
import { addTask, toggleTask } from "@web/tasks/list";

beforeAll(async () => {
  const wasmPath = createRequire(import.meta.url).resolve("@taskies/wasm/pkg/taskies_wasm_bg.wasm");
  await loadDomain({ module_or_path: await readFile(wasmPath) });
});

describe("scaffold task list", () => {
  test("adds tasks in order and toggles completion", () => {
    let tasks = addTask([], "First", "a", 1);
    tasks = addTask(tasks, " Second ", "b", 2);
    expect(tasks.map((task) => [task.title, task.order])).toEqual([
      ["First", 0],
      ["Second", 1],
    ]);

    tasks = toggleTask(tasks, "a", 3);
    expect(tasks[0]?.completedAt).toBe(3);
    tasks = toggleTask(tasks, "a", 4);
    expect(tasks[0]?.completedAt).toBeNull();
  });

  test("rejects an empty title", () => {
    expect(() => addTask([], "  ", "a", 1)).toThrow("title: must not be empty");
  });
});
