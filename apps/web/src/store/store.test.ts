// The same contract runs against every Store implementation (#10).

import "fake-indexeddb/auto";
import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createInbox, createTask, type Task } from "@taskies/wasm";
import { IndexedDbStore, VERSION } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import { emptyDevice, emptySnapshot, type Store } from "@web/store/types";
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
    expect(await (await store()).load()).toEqual(emptySnapshot());
  });

  test("writes, overwrites and deletes", async () => {
    const db = await store();
    await db.write({
      projects: { put: [createInbox("inbox", 1)] },
      tasks: { put: [task("a"), task("b")] },
    });
    await db.write({ tasks: { put: [task("a", "renamed")], delete: ["b"] } });
    const { projects, tasks } = await db.load();
    expect(projects.map((project) => project.id)).toEqual(["inbox"]);
    expect(tasks).toEqual([task("a", "renamed")]);
  });

  test("keeps attachment bytes apart from the records", async () => {
    const db = await store();
    const bytes = new TextEncoder().encode("hello").buffer;
    await db.putBlob({ id: "a1", bytes });
    await db.putBlob({ id: "a2", bytes: new Uint8Array([1, 2]).buffer });
    expect(new TextDecoder().decode(await db.getBlob("a1"))).toBe("hello");
    expect((await db.blobIds()).sort()).toEqual(["a1", "a2"]);
    await db.deleteBlobs(["a1", "missing"]);
    expect(await db.getBlob("a1")).toBeUndefined();
    expect(await db.blobIds()).toEqual(["a2"]);
    expect((await db.load()).attachments).toEqual([]);
  });

  test("keeps nested values intact", async () => {
    const db = await store();
    await db.write({ tasks: { put: [task("a")] } });
    expect((await db.load()).tasks[0]?.due).toEqual({ date: "2026-12-04", time: null });
  });

  test("writes device data with a change and keeps it out of the snapshot", async () => {
    const db = await store();
    const entry = {
      id: "a|tasks|a",
      account: "a",
      kind: "tasks" as const,
      record: "a",
      version: 1,
    };
    await db.write(
      { tasks: { put: [task("a")] } },
      { outbox: { put: [entry] }, secrets: { put: [{ id: "a", secret: "token" }] } }
    );
    const device = await db.loadDevice();
    expect(device.outbox).toEqual([entry]);
    expect(device.secrets).toEqual([{ id: "a", secret: "token" }]);
    expect(Object.keys(await db.load())).not.toContain("outbox");
    await db.write({}, { outbox: { delete: [entry.id] }, secrets: { delete: ["a"] } });
    expect(await db.loadDevice()).toEqual(emptyDevice());
  });
});

describe("IndexedDB store", () => {
  test("a failed write changes nothing", async () => {
    const db = await IndexedDbStore.open(`test-${++counter}`);
    opened.push(db);
    await db.write({ tasks: { put: [task("a")] } });
    // A task without an id violates the key path and aborts the whole transaction.
    const broken = { ...task("b"), id: undefined } as unknown as Task;
    await expect(
      db.write({ tasks: { put: [task("a", "changed"), broken] } })
    ).rejects.toBeDefined();
    expect((await db.load()).tasks).toEqual([task("a")]);
  });

  test("data survives closing and reopening", async () => {
    const name = `test-${++counter}`;
    const first = await IndexedDbStore.open(name);
    await first.write({ tasks: { put: [task("a")] } });
    first.close();
    const second = await IndexedDbStore.open(name);
    opened.push(second);
    expect((await second.load()).tasks).toEqual([task("a")]);
  });
});

describe("IndexedDB migrations", () => {
  test("version 1 data survives the upgrade to the current version", async () => {
    const { openDB } = await import("idb");
    const name = `test-${++counter}`;
    // Build a version 1 database by hand, as the first release created it.
    const v1 = await openDB(name, 1, {
      upgrade(database) {
        database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.createIndex("projectId", "projectId");
        tasks.createIndex("dueDate", "due.date");
        tasks.createIndex("completedAt", "completedAt");
      },
    });
    await v1.put("tasks", task("old"));
    v1.close();

    const upgraded = await IndexedDbStore.open(name);
    opened.push(upgraded);
    const snapshot = await upgraded.load();
    expect(snapshot.tasks.map((row) => row.id)).toEqual(["old"]);
    expect(snapshot.labels).toEqual([]);
    await upgraded.write({ labels: { put: [] }, sections: { put: [] } });
  });

  test("version 3 data gains the settings store in version 4", async () => {
    const { openDB } = await import("idb");
    const name = `test-${++counter}`;
    // Build a version 3 database by hand, as the third release left it.
    const v3 = await openDB(name, 3, {
      upgrade(database) {
        database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.createIndex("projectId", "projectId");
        tasks.createIndex("dueDate", "due.date");
        tasks.createIndex("completedAt", "completedAt");
        tasks.createIndex("parentId", "parentId");
        database
          .createObjectStore("sections", { keyPath: "id" })
          .createIndex("projectId", "projectId");
        database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
        database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
        database.createObjectStore("views", { keyPath: "id" });
      },
    });
    await v3.put("tasks", task("old"));
    await v3.put("projects", createInbox("inbox", 1));
    v3.close();

    const upgraded = await IndexedDbStore.open(name);
    opened.push(upgraded);
    let snapshot = await upgraded.load();
    expect(snapshot.tasks.map((row) => row.id)).toEqual(["old"]);
    expect(snapshot.settings).toEqual([]);
    const settings = { id: "settings", order: 0, defaults: { priority: 2 } };
    await upgraded.write({ settings: { put: [settings] } });
    snapshot = await upgraded.load();
    expect(snapshot.settings).toEqual([settings]);
    // Older project rows load without defaults.
    expect(snapshot.projects[0]?.defaults ?? null).toBeNull();
  });

  test("version 4 data gains the time entries store in version 5", async () => {
    const { openDB } = await import("idb");
    const name = `test-${++counter}`;
    // Build a version 4 database by hand, as the fourth release left it.
    const v4 = await openDB(name, 4, {
      upgrade(database) {
        database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.createIndex("projectId", "projectId");
        tasks.createIndex("dueDate", "due.date");
        tasks.createIndex("completedAt", "completedAt");
        tasks.createIndex("parentId", "parentId");
        database
          .createObjectStore("sections", { keyPath: "id" })
          .createIndex("projectId", "projectId");
        database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
        database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
        database.createObjectStore("views", { keyPath: "id" });
        database.createObjectStore("settings", { keyPath: "id" });
      },
    });
    await v4.put("tasks", task("old"));
    await v4.put("settings", { id: "settings", order: 0, defaults: {} });
    v4.close();

    const upgraded = await IndexedDbStore.open(name);
    opened.push(upgraded);
    expect(VERSION).toBe(7);
    let snapshot = await upgraded.load();
    expect(snapshot.tasks.map((row) => row.id)).toEqual(["old"]);
    expect(snapshot.settings).toHaveLength(1);
    expect(snapshot.timeEntries).toEqual([]);
    const running = {
      id: "e1",
      taskId: "old",
      startedAt: 1_000,
      endedAt: null,
      pausedAt: null,
      pausedMs: 0,
      note: "",
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    await upgraded.write({ timeEntries: { put: [running] } });
    snapshot = await upgraded.load();
    expect(snapshot.timeEntries).toEqual([running]);
  });

  test("version 5 data gains the sync stores in version 6", async () => {
    const { openDB } = await import("idb");
    const name = `test-${++counter}`;
    // Build a version 5 database by hand, as the fifth release left it.
    const v5 = await openDB(name, 5, {
      upgrade(database) {
        database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.createIndex("projectId", "projectId");
        tasks.createIndex("dueDate", "due.date");
        tasks.createIndex("completedAt", "completedAt");
        tasks.createIndex("parentId", "parentId");
        database
          .createObjectStore("sections", { keyPath: "id" })
          .createIndex("projectId", "projectId");
        database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
        database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
        database.createObjectStore("views", { keyPath: "id" });
        database.createObjectStore("settings", { keyPath: "id" });
        const entries = database.createObjectStore("timeEntries", { keyPath: "id" });
        entries.createIndex("taskId", "taskId");
        entries.createIndex("startedAt", "startedAt");
      },
    });
    await v5.put("tasks", task("old"));
    v5.close();

    const upgraded = await IndexedDbStore.open(name);
    opened.push(upgraded);
    expect((await upgraded.load()).tasks.map((row) => row.id)).toEqual(["old"]);
    expect(await upgraded.loadDevice()).toEqual(emptyDevice());
    const account = {
      id: "a1",
      kind: "taskies" as const,
      name: "Server",
      url: "https://tasks.example.com",
      username: "",
      state: { cursor: 3 },
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    await upgraded.write(
      {},
      { accounts: { put: [account] }, meta: { put: [{ id: "x", seq: 3 }] } }
    );
    const device = await upgraded.loadDevice();
    expect(device.accounts).toEqual([account]);
    expect(device.meta).toEqual([{ id: "x", seq: 3 }]);
  });

  test("version 6 data gains attachments and blobs in version 7", async () => {
    const { openDB } = await import("idb");
    const name = `test-${++counter}`;
    // Build a version 6 database through the released steps, then open it at version 7.
    const v6 = await openDB(name, 6, {
      upgrade(database) {
        database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
        const tasks = database.createObjectStore("tasks", { keyPath: "id" });
        tasks.createIndex("projectId", "projectId");
        tasks.createIndex("dueDate", "due.date");
        tasks.createIndex("completedAt", "completedAt");
        tasks.createIndex("parentId", "parentId");
        database
          .createObjectStore("sections", { keyPath: "id" })
          .createIndex("projectId", "projectId");
        database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
        database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
        database.createObjectStore("views", { keyPath: "id" });
        database.createObjectStore("settings", { keyPath: "id" });
        const entries = database.createObjectStore("timeEntries", { keyPath: "id" });
        entries.createIndex("taskId", "taskId");
        entries.createIndex("startedAt", "startedAt");
        database.createObjectStore("accounts", { keyPath: "id" });
        database.createObjectStore("secrets", { keyPath: "id" });
        database.createObjectStore("outbox", { keyPath: "id" }).createIndex("account", "account");
        database.createObjectStore("meta", { keyPath: "id" });
      },
    });
    await v6.put("tasks", task("old"));
    v6.close();

    const upgraded = await IndexedDbStore.open(name);
    opened.push(upgraded);
    expect((await upgraded.load()).tasks.map((row) => row.id)).toEqual(["old"]);
    const attachment = {
      id: "a1",
      taskId: "old",
      name: "note.txt",
      mimeType: "text/plain",
      size: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      createdAt: 1,
      updatedAt: 1,
    };
    await upgraded.write({ attachments: { put: [attachment] } });
    await upgraded.putBlob({ id: "a1", bytes: new TextEncoder().encode("hello").buffer });
    expect((await upgraded.load()).attachments).toEqual([attachment]);
    expect(await upgraded.blobIds()).toEqual(["a1"]);
  });
});
