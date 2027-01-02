// The same contract runs against every Store implementation (#10).

import "fake-indexeddb/auto";
import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createInbox, createProject, createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { IndexedDbStore, UnsupportedStoreVersion, VERSION } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import { type Invoke, NativeStore } from "@web/store/native";
import {
  DEVICE_KINDS,
  type DeviceChange,
  emptyDevice,
  emptySnapshot,
  KINDS,
  STORE_REVISION,
  type Store,
  stampEntries,
} from "@web/store/types";
import { davxState } from "@web/sync/davx";
import { Sync, UnsentAccountChanges } from "@web/sync/engine";
import { NativeKeys } from "@web/sync/keys";
import { Workspace } from "@web/workspace/workspace";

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
  ["native", async () => new NativeStore(fakeApp())],
];

type FakeChange = Record<string, { put?: unknown[]; delete?: string[] }>;
type FakeWrite = {
  change: FakeChange;
  expected?: Record<string, { put?: { id: string }[]; delete?: string[] }>;
  blobBatch?: { id: string; attachments: string[] };
  expectedRevision?: number;
};

/** Checks every part before storing any, like the app's one SQLite transaction. */
function fakeWrite(records: Map<string, Map<string, string>>, change: FakeChange): void {
  const known = [...KINDS, ...DEVICE_KINDS] as string[];
  const parsed = Object.entries(JSON.parse(JSON.stringify(change)) as FakeChange);
  const valid = parsed.every(
    ([kind, rows]) =>
      known.includes(kind) &&
      (rows.put ?? []).every((row) => typeof (row as { id?: unknown }).id === "string")
  );
  if (!valid) throw new Error("A write named an unknown kind or a row without an id.");
  for (const [kind, rows] of parsed) {
    const table = records.get(kind) ?? new Map<string, string>();
    records.set(kind, table);
    for (const id of rows.delete ?? []) table.delete(id);
    for (const row of rows.put ?? []) table.set((row as { id: string }).id, JSON.stringify(row));
  }
}

/**
 * Stands in for the Tauri app's store commands (`packages/native/src/commands.rs`): records
 * cross as JSON, a write that names an unknown kind or a row without an id changes nothing.
 */
function fakeApp(): Invoke {
  const records = new Map<string, Map<string, string>>();
  const blobs = new Map<string, Uint8Array>();
  const staging = new Map<string, Map<string, Uint8Array>>();
  const stagedFiles = (
    { attachments, id }: NonNullable<FakeWrite["blobBatch"]>,
    change: FakeChange
  ) =>
    attachments.map((attachment) => {
      const bytes = staging.get(id)?.get(attachment);
      if (
        !bytes ||
        !change.attachments?.put?.some((row) => (row as { id: string }).id === attachment)
      ) {
        throw new Error("An attachment file was not ready to save.");
      }
      return [attachment, bytes] as const;
    });
  let revision = 0;
  const read = (kinds: readonly string[]) =>
    Object.fromEntries(
      kinds.map((kind) => [
        kind,
        [...(records.get(kind) ?? new Map<string, string>()).entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([, value]) => JSON.parse(value)),
      ])
    );
  const verify = (expected: FakeWrite["expected"]) => {
    for (const [kind, rows] of Object.entries(expected ?? {})) {
      const current = records.get(kind);
      if (
        rows.put?.some((row) => current?.get(row.id) !== JSON.stringify(row)) ||
        rows.delete?.some((id) => current?.has(id))
      ) {
        throw new Error("A record changed in another tab.");
      }
    }
  };
  const commands: Record<string, (args: never, headers?: Record<string, string>) => unknown> = {
    store_load: () => read(KINDS),
    store_load_device: ({ scope }: { scope?: string } = {}) => {
      if (scope === undefined) return read(DEVICE_KINDS);
      const kinds =
        scope === "queue"
          ? ["outbox", "meta"]
          : scope === "sync"
            ? DEVICE_KINDS
            : [...DEVICE_KINDS, ...KINDS];
      const rows = read(kinds);
      rows.meta.push({ id: STORE_REVISION, seq: revision });
      return rows;
    },
    store_create_secret: (row: { id: string; secret: string }) => {
      if (records.get("secrets")?.has(row.id)) return false;
      fakeWrite(records, { secrets: { put: [row] } });
      revision = Math.max(Date.now(), revision + 1);
      return true;
    },
    store_write: ({ change, expected, expectedRevision, blobBatch }: FakeWrite) => {
      if (expectedRevision !== undefined && expectedRevision !== revision) return null;
      verify(expected);
      const files = blobBatch ? stagedFiles(blobBatch, change) : [];
      const next = Math.max(Date.now(), revision + 1);
      const stamped = structuredClone(change);
      stampEntries(stamped as DeviceChange, next);
      fakeWrite(records, stamped);
      for (const [id, bytes] of files) blobs.set(id, bytes);
      if (blobBatch) staging.delete(blobBatch.id);
      revision = next;
      return next;
    },
    blob_get: ({ id }: { id: string }) => {
      const bytes = blobs.get(id);
      const answer = new Uint8Array((bytes?.length ?? 0) + 1);
      if (bytes) {
        answer[0] = 1;
        answer.set(bytes, 1);
      }
      return answer.buffer;
    },
    blob_put: (bytes: Uint8Array, headers?: Record<string, string>) => {
      const id = headers?.["x-blob-id"] ?? "";
      const batch = headers?.["x-blob-batch"];
      const checksum = headers?.["x-blob-checksum"];
      if (batch) {
        const files = staging.get(batch) ?? new Map<string, Uint8Array>();
        files.set(id, new Uint8Array(bytes));
        staging.set(batch, files);
        return true;
      }
      const row = records.get("attachments")?.get(id);
      if (checksum !== undefined && (!row || JSON.parse(row).sha256 !== checksum)) return false;
      blobs.set(id, new Uint8Array(bytes));
      return true;
    },
    blob_delete: ({ ids, batch }: { ids: string[]; batch?: string }) => {
      if (batch) staging.delete(batch);
      else for (const id of ids) blobs.delete(id);
    },
    blob_ids: () => [...blobs.keys()].sort(),
  };
  return async <T>(
    command: string,
    args?: unknown,
    options?: { headers: Record<string, string> }
  ): Promise<T> => {
    const run = commands[command];
    if (!run) throw new Error(`Unknown command ${command}.`);
    return run(args as never, options?.headers) as T;
  };
}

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

  test("creating an existing secret keeps the original value", async () => {
    const db = await store();
    const first = { id: "backup:app", secret: "first" };
    const before = (await db.readQueue()).revision;
    expect(await db.createSecret(first)).toBe(true);
    const inserted = (await db.readQueue()).revision;
    expect(inserted).toBeGreaterThan(before);
    expect(await db.write({}, {}, undefined, [], before)).toBeNull();
    expect(await db.createSecret({ ...first, secret: "second" })).toBe(false);
    expect((await db.readQueue()).revision).toBe(inserted);
    expect((await db.loadDevice()).secrets).toEqual([first]);
  });

  test("opening a damaged store preserves valid edits, original records and files", async () => {
    const db = await store();
    const workspace = await Workspace.open(db);
    const project = await workspace.addProject("Groceries");
    const valid = await workspace.addTask({ projectId: project.id, title: "Milk" });
    const invalid = { ...valid, id: "bad", title: "" };
    const file = await workspace.addAttachment(valid.id, {
      name: "list.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("notes").buffer,
    });
    await db.write({
      tasks: { put: [invalid] },
      attachments: { put: [{ ...file, sha256: "invalid" }] },
    });
    const recovered = await Workspace.open(db);
    expect(recovered.getState().error).toContain("Groceries");
    expect(recovered.snapshot().tasks).toEqual([valid]);
    expect(recovered.snapshot().attachments).toEqual([]);
    await recovered.updateTask(valid.id, { title: "Bread" });
    const reopened = await Workspace.open(db);
    expect(reopened.task(valid.id)?.title).toBe("Bread");
    expect(reopened.task("bad")).toBeUndefined();
    expect((await db.load()).tasks).toContainEqual(invalid);
    expect(await (await db.getBlob(file.id))?.text()).toBe("notes");
    await reopened.importBackup({ tasks: { put: [{ ...invalid, title: "Repaired" }] } });
    expect(reopened.quarantined("tasks", "bad")).toBe(false);
    expect((await Workspace.open(db)).task("bad")?.title).toBe("Repaired");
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
    const bytes = new Blob(["hello"]);
    await db.putBlob({ id: "a1", bytes });
    await db.putBlob({ id: "a2", bytes: new Blob([new Uint8Array([1, 2])]) });
    expect(await (await db.getBlob("a1"))?.text()).toBe("hello");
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
      at: 1,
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

test("a stale task editor cannot overwrite another tab's saved notes", async () => {
  const name = `test-${++counter}`;
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  opened.push(first, second);
  // The full record is compared, even if both edits have the same timestamp.
  const clock = () => 1_800_000_000_000;
  const author = await Workspace.open(first, clock);
  const task = await author.addTask({ title: "Review" });
  const stale = await Workspace.open(second, clock);

  await author.updateTask(task.id, { notes: "Keep the saved notes" });
  await expect(stale.updateTask(task.id, { title: "Stale rename" })).rejects.toThrow(
    "changed in another tab"
  );
  expect((await second.load()).tasks[0]).toMatchObject({
    title: "Review",
    notes: "Keep the saved notes",
  });

  const refreshed = await Workspace.open(second, clock);
  await refreshed.updateTask(task.id, { title: "Rename after reload" });
  expect((await first.load()).tasks[0]).toMatchObject({
    title: "Rename after reload",
    notes: "Keep the saved notes",
  });
});

test("a stale project rename cannot overwrite defaults saved by another tab", async () => {
  const name = `test-${++counter}`;
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  opened.push(first, second);
  const clock = () => 1_800_000_000_000;
  const author = await Workspace.open(first, clock);
  const project = await author.addProject("Saved project");
  const stale = await Workspace.open(second, clock);

  await author.setProjectDefaults(project.id, { priority: 2 });
  await expect(stale.renameProject(project.id, "Stale rename")).rejects.toThrow(
    "changed in another tab"
  );
  const current = (await second.load()).projects.find(({ id }) => id === project.id);
  expect(current).toMatchObject({ name: "Saved project", defaults: { priority: 2 } });

  const refreshed = await Workspace.open(second, clock);
  await refreshed.renameProject(project.id, "Retried rename");
  expect((await first.load()).projects.find(({ id }) => id === project.id)).toMatchObject({
    name: "Retried rename",
    defaults: { priority: 2 },
  });
});

test("a rejected stale rename keeps a concurrent task creation visible", async () => {
  const name = `test-${++counter}`;
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  opened.push(first, second);
  const author = await Workspace.open(first);
  const project = await author.addProject("Saved project");
  const older = await Workspace.open(second);
  await author.setProjectDefaults(project.id, { priority: 2 });

  const rename = older.renameProject(project.id, "Stale rename");
  const creation = older.addTask({ title: "Keep this new task" });
  await expect(rename).rejects.toThrow("changed in another tab");
  const created = await creation;

  expect(older.task(created.id)).toEqual(created);
  expect((await second.load()).tasks).toContainEqual(created);
});

test("a stale label rename cannot overwrite a colour saved by another tab", async () => {
  const name = `test-${++counter}`;
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  opened.push(first, second);
  const clock = () => 1_800_000_000_000;
  const author = await Workspace.open(first, clock);
  const label = await author.addLabel("Saved-label");
  const stale = await Workspace.open(second, clock);

  await author.recolorLabel(label.id, "violet");
  await expect(stale.renameLabel(label.id, "Stale-rename")).rejects.toThrow(
    "changed in another tab"
  );
  expect((await first.load()).labels).toMatchObject([
    { id: label.id, name: "Saved-label", color: "violet" },
  ]);
});

test("a stale native task edit leaves the newer task and device metadata intact", async () => {
  const app = fakeApp();
  const first = new NativeStore(app);
  const second = new NativeStore(app);
  const workspace = await Workspace.open(first);
  const task = await workspace.addTask({ title: "Keep both devices up to date" });
  await workspace.updateTask(task.id, { notes: "Saved on the other device" });

  await expect(
    second.write(
      { tasks: { put: [{ ...task, notes: "Stale edit" }] } },
      { meta: { put: [{ id: "sync-cursor", seq: 4 }] } },
      { tasks: { put: [task] } }
    )
  ).rejects.toThrow("changed in another tab");
  expect((await first.load()).tasks[0]?.notes).toEqual("Saved on the other device");
  expect((await first.loadDevice()).meta).toEqual([]);
});

test("refuses a different IndexedDB version without changing its records", async () => {
  const { openDB, deleteDB } = await import("idb");
  for (const version of [VERSION - 1, VERSION + 1]) {
    const name = `test-${++counter}`;
    const original = await openDB(name, version, {
      upgrade(database) {
        database.createObjectStore("tasks", { keyPath: "id" });
      },
    });
    await original.put("tasks", task("existing"));
    original.close();
    await expect(IndexedDbStore.open(name)).rejects.toBeInstanceOf(UnsupportedStoreVersion);
    const untouched = await openDB(name);
    expect(untouched.version).toBe(version);
    expect(await untouched.get("tasks", "existing")).toEqual(task("existing"));
    untouched.close();
    await deleteDB(name);
  }
});

test("an idle native sync checks credentials without reading workspace rows", async () => {
  const app = fakeApp();
  const scopes: unknown[] = [];
  let locked = false;
  const store = new NativeStore(async <T>(command: string, args?: Parameters<Invoke>[1]) => {
    if (command === "store_load_device") {
      const scope = (args as { scope?: string } | undefined)?.scope;
      scopes.push(scope);
      if (locked) {
        const device = await app<Record<string, unknown>>(command, args);
        return { ...device, secrets: [], credentialsLocked: true } as T;
      }
    }
    return app<T>(command, args);
  });
  const workspace = await Workspace.open(store);
  let requests = 0;
  const sync = await Sync.open(workspace, store, {
    taskies: {
      async run({ account }) {
        requests++;
        return { state: account.state, remote: {}, meta: [], done: [], warnings: [] };
      },
    },
  });
  const account = await sync.addAccount(
    { kind: "taskies", name: "Test", url: "https://tasks.example", order: 0 },
    "saved"
  );
  scopes.length = 0;
  await sync.run(account.id);
  expect(requests).toBe(2);
  expect(scopes).toEqual(["sync", "sync"]);

  locked = true;
  scopes.length = 0;
  await sync.run(account.id);
  expect(requests).toBe(2);
  expect(scopes).toEqual(["sync"]);
  expect(sync.getState().status[account.id]?.status).toBe("locked");
});

test("a locked native credential store keeps local edits and the outbox until reopening", async () => {
  const app = fakeApp();
  let locked = false;
  const store = new NativeStore(async <T>(command: string, args?: Parameters<Invoke>[1]) => {
    if (command === "store_load_device" && locked) {
      const device = await app<Record<string, unknown>>(command, args);
      return { ...device, secrets: undefined, credentialsLocked: true } as T;
    }
    return app<T>(command, args);
  });
  const first = await Workspace.open(store);
  const seed = await Sync.open(first, store, {});
  const account = await seed.addAccount(
    {
      kind: "caldav",
      name: "Personal",
      username: "test",
      url: "https://personal.example",
      order: 0,
    },
    "saved"
  );
  const project = await first.addProject({ account: account.id, name: "Training" });
  seed.stop();

  locked = true;
  const workspace = await Workspace.open(store);
  let requests = 0;
  const sync = await Sync.open(workspace, store, {
    caldav: {
      async run() {
        requests++;
        throw new Error("No request expected");
      },
    },
  });
  try {
    expect((await workspace.deviceAccounts())[0].id).toBe(account.id);
    await expect(workspace.deviceSecrets()).rejects.toThrow("Unlock the secret store");
    const before = sync.pending(account.id);
    await workspace.addTask({ projectId: project.id, title: "Offline edit" });
    await sync.runAll(true);
    expect(sync.pending(account.id)).toBe(before + 1);
    expect(requests).toBe(0);
    expect(sync.getState().status[account.id]).toMatchObject({
      status: "locked",
      credentialsLocked: true,
    });
    await expect(sync.setSecret(account.id, "replacement")).rejects.toThrow("Unlock");
    await expect(sync.removeAccount(account.id, false)).rejects.toThrow("Unlock");
  } finally {
    sync.stop();
  }
  locked = false;
  const reopened = await Workspace.open(store);
  const resumed = await Sync.open(reopened, store, {});
  try {
    expect(resumed.secret(account.id)).toBe("saved");
    expect(resumed.pending(account.id)).toBeGreaterThan(0);
    expect(reopened.snapshot().tasks.map((task) => task.title)).toContain("Offline edit");
  } finally {
    resumed.stop();
  }
});

for (const keep of [true, false]) {
  test(`removing DAVx⁵ with a locked native store never touches credentials (keep=${keep})`, async () => {
    const app = fakeApp();
    const commands: string[] = [];
    const writes: FakeChange[] = [];
    const invoke: Invoke = async <T>(command: string, args?: Parameters<Invoke>[1]) => {
      commands.push(command);
      if (command === "store_load_device") {
        const device = await app<Record<string, unknown>>(command, args);
        return { ...device, secrets: undefined, credentialsLocked: true } as T;
      }
      if (command === "store_write") writes.push((args as { change: FakeChange }).change);
      return app<T>(command, args);
    };
    const store = new NativeStore(invoke);
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, {}, { keys: new NativeKeys(invoke) });
    try {
      const list = { id: "list", account: "Work", name: "Trips", writable: true };
      const project = createProject({ name: list.name, order: 0 }, "project", 1);
      const account = await sync.addAccount(
        { kind: "davx", name: list.name, url: "", username: list.account, order: 0 },
        undefined,
        davxState("opentasks", list, project.id),
        { projects: { put: [project] } }
      );
      const task = await workspace.addTask({ projectId: project.id, title: "Book tickets" });
      expect(sync.pending(account.id)).toBeGreaterThan(0);

      const review = keep
        ? undefined
        : await sync.removeAccount(account.id, false).catch((error: unknown) => error);
      if (!keep) expect(review).toBeInstanceOf(UnsentAccountChanges);
      commands.length = writes.length = 0;
      await sync.removeAccount(
        account.id,
        keep,
        review instanceof UnsentAccountChanges ? review : undefined
      );
      expect(commands).toEqual(["store_load_device", "store_write"]);
      expect(writes[0]).not.toHaveProperty("secrets");
      expect(sync.account(account.id)).toBeUndefined();
      expect(sync.pending(account.id)).toBe(0);
      const saved = await store.load();
      expect(saved.tasks).toEqual(keep ? [task] : []);
      expect(saved.projects.find((row) => row.id === project.id)).toEqual(
        keep ? project : undefined
      );
      const device = await app<ReturnType<typeof emptyDevice>>("store_load_device");
      expect(device.accounts).toEqual([]);
      expect(device.outbox).toEqual([]);
    } finally {
      sync.stop();
    }
  });
}
