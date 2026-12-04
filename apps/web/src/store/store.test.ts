// The same contract runs against every Store implementation (#10).

import "fake-indexeddb/auto";
import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createInbox, createTask, type Task } from "@taskies/wasm";
import { IndexedDbStore } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import type { Store } from "@web/store/types";
import { loadTestDomain } from "@web/testing/domain";

beforeAll(loadTestDomain);

let opened: Store[] = [];
let counter = 0;

afterEach(() => {
  for (const store of opened) {
    store.close();
  }
  opened = [];
});

const implementations: [string, () => Promise<Store>][] = [
  ["memory", async () => new MemoryStore()],
  ["IndexedDB", async () => IndexedDbStore.open(`test-${++counter}`)],
];

function task(id: string, title = id): Task {
  return createTask(
    { projectId: "inbox", title, notes: "", due: { date: "2026-12-04", time: null }, order: 0 },
    id,
    1
  );
}

describe.each(implementations)("%s store", (_name, open) => {
  async function store(): Promise<Store> {
    const created = await open();
    opened.push(created);
    return created;
  }

  test("starts empty", async () => {
    expect(await (await store()).load()).toEqual({ projects: [], tasks: [] });
  });

  test("writes, overwrites and deletes", async () => {
    const db = await store();
    await db.write({ putProjects: [createInbox("inbox", 1)], putTasks: [task("a"), task("b")] });
    await db.write({ putTasks: [task("a", "renamed")], deleteTasks: ["b"] });
    const { projects, tasks } = await db.load();
    expect(projects.map((project) => project.id)).toEqual(["inbox"]);
    expect(tasks).toEqual([task("a", "renamed")]);
  });

  test("keeps nested values intact", async () => {
    const db = await store();
    await db.write({ putTasks: [task("a")] });
    expect((await db.load()).tasks[0]?.due).toEqual({ date: "2026-12-04", time: null });
  });
});

describe("IndexedDB store", () => {
  test("a failed write changes nothing", async () => {
    const db = await IndexedDbStore.open(`test-${++counter}`);
    opened.push(db);
    await db.write({ putTasks: [task("a")] });
    // A task without an id violates the key path and aborts the whole transaction.
    const broken = { ...task("b"), id: undefined } as unknown as Task;
    await expect(db.write({ putTasks: [task("a", "changed"), broken] })).rejects.toBeDefined();
    expect((await db.load()).tasks).toEqual([task("a")]);
  });

  test("data survives closing and reopening", async () => {
    const name = `test-${++counter}`;
    const first = await IndexedDbStore.open(name);
    await first.write({ putTasks: [task("a")] });
    first.close();
    const second = await IndexedDbStore.open(name);
    opened.push(second);
    expect((await second.load()).tasks).toEqual([task("a")]);
  });
});
