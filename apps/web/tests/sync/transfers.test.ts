import { beforeAll, expect, test } from "@rstest/core";
import { openRecord, sealRecord } from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { testVault } from "@test/vault";
import { MemoryStore } from "@web/store/memory";
import { type Kind, syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import {
  type Adapter,
  type Files,
  type Row,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { defaultOptions } from "@web/views/options";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

type RecordRow = { kind: Kind; id: string; data: Row | null; seq: number };

/** Two separate revisioned accounts accessed through each device's own local IDs. */
class Accounts implements Adapter {
  rows = new Map<string, Map<string, RecordRow>>();
  stored = new Map<string, Blob>();
  revision = 0;
  unreadable = false;
  interruptDelete = false;
  files: Files = {
    upload: async ({ account, attachment, file }) => {
      this.stored.set(`${account.name}:${attachment.id}`, file);
      return true;
    },
    download: async ({ account, attachment }) => {
      const file = this.stored.get(`${account.name}:${attachment.id}`);
      if (!file || this.unreadable) throw new Error("File not ready");
      return file;
    },
  };

  beforeRetire?: () => Promise<void>;
  async retire(input: RunInput) {
    await this.beforeRetire?.();
    const rows = this.rows.get(input.account.name);
    if (
      !input.changes.every(
        ({ entry }) => rows?.get(`${entry.kind}:${entry.record}`)?.seq === input.meta.get(entry.id)
      )
    )
      return false;
    await this.run(input);
    return true;
  }

  async run({ account, changes, meta }: RunInput) {
    const rows = this.rows.get(account.name) ?? new Map<string, RecordRow>();
    this.rows.set(account.name, rows);
    const output: RunOutput = { state: {}, remote: {}, meta: [], done: [], warnings: [] };
    const accepted = new Set<string>();
    for (const { entry, data } of changes) {
      const key = `${entry.kind}:${entry.record}`;
      const current = rows.get(key);
      if (current?.seq === meta.get(entry.id)) {
        rows.set(key, {
          kind: entry.kind,
          id: entry.record,
          data: structuredClone(data),
          seq: ++this.revision,
        });
        accepted.add(entry.id);
      }
      output.done.push(entry.id);
    }
    if (this.interruptDelete && changes.some(({ data }) => !data)) {
      this.interruptDelete = false;
      throw new Error("Confirmation lost");
    }
    for (const { kind, id, data, seq } of rows.values()) {
      const key = syncKey(account.id, kind, id);
      if (meta.get(key) === seq) continue;
      output.meta.push({ id: key, seq });
      if (!accepted.has(key)) remoteRow(output.remote, kind, id, structuredClone(data));
    }
    return output;
  }
}

async function device(server: Accounts, prefix: string, store = new MemoryStore()) {
  let n = 0;
  const id = () => `${prefix}-${++n}`;
  const workspace = await Workspace.open(store, Date.now, id);
  const sync = await Sync.open(workspace, store, { taskies: server }, { id });
  const account = async (name: string) =>
    sync.getState().accounts.find((row) => row.name === name) ??
    (await sync.addAccount(
      { kind: "taskies", name, order: 0, url: `https://${name}.example.org` },
      "demo"
    ));
  const source = (await account("first")).id;
  const destination = (await account("second")).id;
  return { sync, workspace, store, source, destination };
}

async function setup() {
  const server = new Accounts();
  const one = await device(server, "one");
  const { workspace, source, destination } = one;
  const root = await workspace.addProject({ name: "Office", account: source });
  const child = await workspace.addProject({ name: "Visits", parentId: root.id });
  const section = await workspace.addSection(child.id, "Visits");
  const task = await workspace.addTask({
    projectId: child.id,
    sectionId: section.id,
    title: "Call",
    notes: "Bring badge",
  });
  await workspace.addTask({
    projectId: child.id,
    sectionId: section.id,
    parentId: task.id,
    title: "Prepare",
  });
  await workspace.addEntry({ taskId: task.id, startedAt: 1_000, minutes: 5, note: "Notes" });
  const file = await workspace.addAttachment(task.id, {
    name: "visit.txt",
    type: "text/plain",
    bytes: new TextEncoder().encode("visit").buffer,
  });
  await workspace.setDefaults({ projectId: child.id, sectionId: section.id });
  const view = defaultOptions("project");
  view.board.collapsed = [section.id];
  await workspace.setViewOptions(`project:${child.id}`, view);
  await one.sync.runAll();
  const two = await device(server, "two");
  const moved = await workspace.moveToAccount(root.id, destination);
  return { server, one, two, root, child, task, file, moved };
}

test("a moved project without task defaults still matches its encrypted copy", async () => {
  await loadTestCrypto();
  const { one, moved } = await setup();
  const { meta } = await one.store.loadDevice();
  const move = meta.find((row) => row.move)?.move;
  const project = move?.rows.find(({ copy }) => copy === moved)?.expected;
  expect(project).toMatchObject({ id: moved });
  const { keys } = testVault();
  const sealed = sealRecord(keys, "projects", moved, project);
  const stored = openRecord(keys, "projects", moved, sealed);
  expect(stored).not.toHaveProperty("defaults");
  expect(stored).toStrictEqual(project);
});

for (const order of ["source first", "destination first"]) {
  test(`two devices keep the whole project after a restart, ${order}`, async () => {
    const { server, one, two, root, task, file, moved } = await setup();
    expect(moved).not.toBe(root.id);
    expect((await one.store.loadDevice()).meta.some((row) => row.move)).toBe(true);
    const resumed = await device(server, "resumed", one.store);
    await resumed.sync.runAll();
    expect(resumed.workspace.project(root.id)).toBeUndefined();
    expect(resumed.workspace.project(moved)?.account).toBe(resumed.destination);
    expect((await resumed.store.loadDevice()).meta.some((row) => row.move)).toBe(false);
    const ids =
      order === "source first" ? [two.source, two.destination] : [two.destination, two.source];
    await two.sync.run(ids[0]);
    const other = await device(server, "reload", two.store);
    await other.sync.run(ids[1]);
    const state = other.workspace.snapshot();
    expect(other.workspace.project(root.id)).toBeUndefined();
    expect(other.workspace.project(moved)?.account).toBe(other.destination);
    const list = state.projects.find((item) => item.parentId === moved);
    const item = state.tasks.find((row) => row.title === "Call");
    expect(item?.id).not.toBe(task.id);
    expect(item?.notes).toBe("Bring badge");
    expect(item?.projectId).toBe(list?.id);
    expect(state.tasks.find((row) => row.title === "Prepare")?.parentId).toBe(item?.id);
    expect(state.sections[0]?.id).toBe(item?.sectionId);
    expect(state.timeEntries[0]?.taskId).toBe(item?.id);
    expect(state.attachments[0]?.taskId).toBe(item?.id);
    expect(state.attachments[0]?.id).not.toBe(file.id);
    expect(await (await other.sync.download(state.attachments[0].id))?.text()).toBe("visit");
    expect(resumed.workspace.settings().defaults).toMatchObject({
      projectId: list?.id,
      sectionId: item?.sectionId,
    });
    expect(resumed.workspace.viewOptions(`project:${list?.id}`)?.board.collapsed).toEqual([
      item?.sectionId,
    ]);
  });
}

test("unreadable destination bytes hold the source through a restart and retry", async () => {
  const { server, one, root, moved } = await setup();
  server.unreadable = true;
  await one.sync.runAll();
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  expect(server.rows.get("first")?.get(`projects:${root.id}`)?.data).toBeTruthy();
  server.unreadable = false;
  const resumed = await device(server, "again", one.store);
  await resumed.sync.runAll();
  expect(resumed.workspace.project(root.id)).toBeUndefined();
  expect(resumed.workspace.project(moved)?.account).toBe(one.destination);
});

test("an edit on the other device retains both copies for review", async () => {
  const { one, two, task, moved } = await setup();
  await two.workspace.updateTask(task.id, { notes: "New source note" });
  await two.sync.run(two.source);
  await one.sync.runAll();
  expect(one.workspace.task(task.id)?.notes).toBe("New source note");
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
  expect(one.sync.getState().status[one.source]?.message).toContain("Both copies");
});

test("a rejected retirement preserves both copies and can retry after restart", async () => {
  const { server, one, root, moved } = await setup();
  server.beforeRetire = async () => {
    throw new SyncError("The server answered 404.", "error");
  };
  await one.sync.runAll();
  expect(one.sync.getState().status[one.source]?.message).toBe("The server answered 404.");
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
  expect(server.rows.get("first")?.get(`projects:${root.id}`)?.data).toBeTruthy();
  expect((await one.store.loadDevice()).meta.some((row) => row.move)).toBe(true);

  server.beforeRetire = undefined;
  const resumed = await device(server, "again", one.store);
  await resumed.sync.runAll();
  expect(resumed.workspace.project(root.id)).toBeUndefined();
  expect(resumed.workspace.project(moved)?.account).toBe(one.destination);
  expect(resumed.workspace.snapshot().tasks).toHaveLength(2);
});

test("a lost retirement response reconciles after restart without duplicating tasks", async () => {
  const { server, one, root, moved } = await setup();
  server.interruptDelete = true;
  await one.sync.runAll();
  const resumed = await device(server, "again", one.store);
  await resumed.sync.runAll();
  expect(resumed.workspace.project(root.id)).toBeUndefined();
  expect(resumed.workspace.project(moved)?.account).toBe(one.destination);
  expect(resumed.workspace.snapshot().tasks).toHaveLength(2);
  expect((await resumed.store.loadDevice()).meta.some((row) => row.move)).toBe(false);
});

test("an edit at retirement keeps the complete original hierarchy", async () => {
  const { server, one, two, task, moved, root } = await setup();
  server.beforeRetire = async () => {
    await two.workspace.updateTask(task.id, { notes: "Edited during retirement" });
    await two.sync.run(two.source);
  };
  await one.sync.runAll();
  expect(one.sync.getState().status[one.source]?.message).toContain("Both copies");
  await one.sync.runAll();
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  expect(one.workspace.task(task.id)?.notes).toBe("Edited during retirement");
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
  expect(one.workspace.snapshot().attachments).toHaveLength(2);
});

test("an unsent local edit waits instead of deleting the original", async () => {
  const { one, task, root } = await setup();
  await one.workspace.updateTask(task.id, { notes: "Keep me" });
  await one.sync.run(one.destination);
  expect(one.workspace.task(task.id)?.notes).toBe("Keep me");
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  await one.sync.runAll();
  expect(one.workspace.task(task.id)?.notes).toBe("Keep me");
});
