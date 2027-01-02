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
import { drop } from "@web/views/drag";
import { defaultOptions } from "@web/views/options";
import { INBOX, Workspace } from "@web/workspace/workspace";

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
  beforeRun?: (input: RunInput) => Promise<void>;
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

  async run(input: RunInput) {
    await this.beforeRun?.(input);
    const { account, changes, meta } = input;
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
  const sync = await Sync.open(workspace, store, { taskies: server, caldav: server }, { id });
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

async function sourceProject() {
  const server = new Accounts();
  const one = await device(server, "one");
  const { workspace, source } = one;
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
  return { server, one, root, child, task, file };
}

async function setup() {
  const { server, one, root, child, task, file } = await sourceProject();
  const two = await device(server, "two");
  const moved = await one.workspace.moveToAccount(root.id, one.destination);
  return { server, one, two, root, child, task, file, moved };
}

async function uncachedProject() {
  const source = await sourceProject();
  const two = await device(source.server, "two");
  await two.sync.run(two.source);
  expect(two.workspace.attachment(source.file.id)).toBeDefined();
  expect(await two.workspace.blob(source.file.id)).toBeUndefined();
  return { ...source, two };
}

test("moving a project to this device keeps unopened files across restart", async () => {
  const { server, two, root, file } = await uncachedProject();
  await two.workspace.moveToAccount(root.id, null);
  await two.sync.run(two.source);
  expect(server.rows.get("first")?.get(`attachments:${file.id}`)?.data).toBeNull();
  const reopened = await Workspace.open(two.store);
  expect(reopened.project(root.id)?.account).toBeUndefined();
  expect(await (await reopened.blob(file.id))?.text()).toBe("visit");
});

test.each(["unavailable", "corrupt"])(
  "moving a project to this device leaves the original alone when a file is %s",
  async (problem) => {
    const { server, two, root, file } = await uncachedProject();
    if (problem === "unavailable") server.unreadable = true;
    else server.stored.set(`first:${file.id}`, new Blob(["wrong"]));
    const pending = (await two.store.loadDevice()).outbox;
    await expect(two.workspace.moveToAccount(root.id, null)).rejects.toThrow("attachment");
    expect((await Workspace.open(two.store)).project(root.id)?.account).toBe(two.source);
    expect((await two.store.loadDevice()).outbox).toEqual(pending);
    await two.sync.run(two.source);
    expect(server.rows.get("first")?.get(`attachments:${file.id}`)?.data).toBeTruthy();
    expect(await two.workspace.blob(file.id)).toBeUndefined();
  }
);

test("a project with an attachment added in another tab cannot be moved from a stale view", async () => {
  const { two, root, task } = await uncachedProject();
  const other = await Workspace.open(two.store, Date.now, () => "new-file");
  await other.addAttachment(task.id, {
    name: "new.txt",
    type: "text/plain",
    bytes: new TextEncoder().encode("new").buffer,
  });
  await expect(two.workspace.moveToAccount(root.id, null)).rejects.toThrow("changed");
  const reopened = await Workspace.open(two.store);
  expect(reopened.project(root.id)?.account).toBe(two.source);
  expect(await (await reopened.blob("new-file"))?.text()).toBe("new");
});

test("moving a task from the Inbox syncs its subtasks, time and files", async () => {
  const server = new Accounts();
  const { workspace, sync, source } = await device(server, "one");
  const project = await workspace.addProject({ name: "Work", account: source });
  const section = await workspace.addSection(project.id, "Doing");
  const task = await workspace.addTask({ title: "Invoice" });
  const child = await workspace.addTask({ title: "Scan", parentId: task.id });
  const time = await workspace.addEntry({ taskId: task.id, startedAt: 1_000, minutes: 5 });
  const file = await workspace.addAttachment(child.id, {
    name: "invoice.txt",
    type: "text/plain",
    bytes: new TextEncoder().encode("invoice").buffer,
  });
  await workspace.moveTask(task.id, { projectId: project.id, sectionId: section.id });
  await sync.run(source);
  const rows = server.rows.get("first");
  expect(rows?.get(`tasks:${task.id}`)?.data).toMatchObject({ projectId: project.id });
  expect(rows?.get(`tasks:${child.id}`)?.data).toMatchObject({
    projectId: project.id,
    parentId: task.id,
  });
  expect(rows?.get(`timeEntries:${time.id}`)?.data).toMatchObject({ taskId: task.id });
  expect(rows?.get(`attachments:${file.id}`)?.data).toMatchObject({ taskId: child.id });
  expect(await server.stored.get(`first:${file.id}`)?.text()).toBe("invoice");
});

test("moving a task out of its account keeps its unopened file on this device", async () => {
  const { server, two, task, file } = await uncachedProject();
  const [time] = two.workspace.snapshot().timeEntries;
  await two.workspace.moveTask(task.id, { projectId: INBOX });
  await two.sync.run(two.source);
  const rows = server.rows.get("first");
  expect(rows?.get(`tasks:${task.id}`)?.data).toBeNull();
  expect(rows?.get(`attachments:${file.id}`)?.data).toBeNull();
  expect(rows?.get(`timeEntries:${time.id}`)?.data).toBeNull();
  const reopened = await Workspace.open(two.store);
  expect(reopened.task(task.id)?.projectId).toBe(INBOX);
  expect(await (await reopened.blob(file.id))?.text()).toBe("visit");
  expect(reopened.entry(time.id)?.taskId).toBe(task.id);
});

test.each(["source", "destination"] as const)(
  "moving a task between accounts transfers its time and file when the %s syncs first",
  async (first) => {
    const { server, two, task, file } = await uncachedProject();
    const [time] = two.workspace.snapshot().timeEntries;
    const project = await two.workspace.addProject({ name: "Other", account: two.destination });
    await two.workspace.moveTask(task.id, { projectId: project.id });
    await two.sync.run(two[first]);
    await two.sync.run(two[first === "source" ? "destination" : "source"]);
    const old = server.rows.get("first");
    const moved = server.rows.get("second");
    expect(old?.get(`attachments:${file.id}`)?.data).toBeNull();
    expect(old?.get(`timeEntries:${time.id}`)?.data).toBeNull();
    expect(moved?.get(`tasks:${task.id}`)?.data).toMatchObject({ projectId: project.id });
    expect(moved?.get(`timeEntries:${time.id}`)?.data).toMatchObject({ taskId: task.id });
    expect(moved?.get(`attachments:${file.id}`)?.data).toMatchObject({ taskId: task.id });
    expect(await server.stored.get(`second:${file.id}`)?.text()).toBe("visit");
  }
);

test("moving a task does not queue source deletion if its file cannot be downloaded", async () => {
  const { server, two, task, child } = await uncachedProject();
  server.unreadable = true;
  await expect(two.workspace.moveTask(task.id, { projectId: INBOX })).rejects.toThrow("attachment");
  expect(two.workspace.task(task.id)?.projectId).toBe(child.id);
  expect(two.sync.pending(two.source)).toBe(0);
});

test("a sidebar drop cannot reparent a project into a different account", async () => {
  const { two, child } = await uncachedProject();
  const local = await two.workspace.addProject({ name: "Local", account: "" });
  const task = await two.workspace.addTask({ title: "Kept", projectId: local.id });
  const move = drop(
    two.workspace.getState(),
    { type: "project", id: local.id, label: local.name },
    { type: "project", id: child.id, label: child.name },
    false
  );
  expect(move?.kind).toBe("project");
  if (move?.kind !== "project") return;
  await expect(two.workspace.updateProject(move.id, move.patch)).rejects.toThrow("account");
  expect(two.workspace.project(local.id)?.parentId).toBeNull();
  expect(two.workspace.task(task.id)?.projectId).toBe(local.id);
  expect(two.sync.pending(two.source)).toBe(0);
});

async function queueOtherAccount({ sync, workspace }: Awaited<ReturnType<typeof device>>) {
  const account = await sync.addAccount(
    {
      kind: "caldav",
      name: "Calendar",
      order: 0,
      url: "https://calendar.example.org",
      username: "calendar",
    },
    "calendar-secret"
  );
  const project = await workspace.addProject({ name: "Personal", account: account.id });
  const task = await workspace.addTask({ projectId: project.id, title: "Independent task" });
  return { account, task };
}

function pause() {
  let entered!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return {
    started,
    resume,
    wait: () => {
      entered();
      return released;
    },
  };
}

test("an attachment added while a project move is downloading files stops the move", async () => {
  const { server, two, root, task } = await uncachedProject();
  const download = server.files.download;
  const delayed = pause();
  server.files.download = async (input) => {
    await delayed.wait();
    return download(input);
  };
  const outcome = expect(two.workspace.moveToAccount(root.id, null)).rejects.toThrow("changed");
  await delayed.started;
  try {
    const other = await Workspace.open(two.store, Date.now, () => "new-file");
    await other.addAttachment(task.id, {
      name: "new.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("new").buffer,
    });
  } finally {
    delayed.resume();
    await outcome;
  }
  const reopened = await Workspace.open(two.store);
  expect(reopened.project(root.id)?.account).toBe(two.source);
  expect(await (await reopened.blob("new-file"))?.text()).toBe("new");
});

function completesBeforeNextTurn(work: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    work.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ]);
}

test("another account syncs while a project move waits for retirement", async () => {
  const { server, one, root, moved } = await setup();
  const { account, task } = await queueOtherAccount(one);
  const retirement = pause();
  server.beforeRetire = retirement.wait;
  const transfer = one.sync.runAccount(one.destination, true);
  await retirement.started;
  const source = one.sync.runAccount(one.source, true);
  const healthy = one.sync.runAccount(account.id, true);
  try {
    expect(await completesBeforeNextTurn(healthy)).toBe(true);
    expect(await completesBeforeNextTurn(source)).toBe(false);
    expect(one.sync.getState().status[account.id]?.status).toBe("synced");
    expect(server.rows.get(account.name)?.get(`tasks:${task.id}`)?.data).toMatchObject({
      title: task.title,
    });
    expect(one.sync.pending(account.id)).toBe(0);
    expect(server.rows.get("first")?.get(`projects:${root.id}`)?.data).toBeTruthy();
    const saved = await one.store.loadDevice();
    expect(saved.meta.some(({ move }) => move?.destination === one.destination)).toBe(true);
    expect(saved.secrets).toContainEqual({ id: account.id, secret: "calendar-secret" });
  } finally {
    retirement.resume();
    await Promise.all([transfer, healthy, source]);
  }
  expect(one.workspace.project(root.id)).toBeUndefined();
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
});

test("a slow unrelated account does not stop a verified project move", async () => {
  const { server, one, root, moved } = await setup();
  const { account, task } = await queueOtherAccount(one);
  const calendar = pause();
  server.beforeRun = async ({ account: running }) => {
    if (running.id === account.id) await calendar.wait();
  };
  const slow = one.sync.runAccount(account.id, true);
  await calendar.started;
  const transfer = one.sync.runAccount(one.destination, true);
  try {
    await transfer;
    expect(one.workspace.project(root.id)).toBeUndefined();
    expect(one.workspace.project(moved)?.account).toBe(one.destination);
    expect(one.sync.pending(account.id)).toBeGreaterThan(0);
    expect((await one.store.loadDevice()).meta.some(({ move }) => move)).toBe(false);
  } finally {
    calendar.resume();
    await Promise.all([transfer, slow]);
  }
  expect(server.rows.get(account.name)?.get(`tasks:${task.id}`)?.data).toMatchObject({
    title: task.title,
  });
});

test("an unavailable source does not block a later saved move to the same destination", async () => {
  const { server, one, root, moved } = await setup();
  const archive = await one.sync.addAccount(
    { kind: "taskies", name: "archive", order: 0, url: "https://archive.example.org" },
    "archive-secret"
  );
  const { meta } = await one.store.loadDevice();
  const ready = meta.find(({ move }) => move?.destination === one.destination);
  if (!ready?.move) throw new Error("Move marker was not saved");
  const waiting = {
    ...ready,
    id: `${archive.id}|moves|waiting`,
    move: { ...ready.move, source: archive.id },
  };
  await one.store.write({}, { meta: { delete: [ready.id], put: [waiting, ready] } });

  const reopened = await device(server, "reopened", one.store);
  await reopened.sync.runAccount(one.source, true);
  await reopened.sync.runAccount(one.destination, true);

  expect(reopened.workspace.project(root.id)).toBeUndefined();
  expect(reopened.workspace.project(moved)?.account).toBe(one.destination);
  expect((await one.store.loadDevice()).meta.filter(({ move }) => move)).toEqual([waiting]);
});

async function changeCalendarTask(server: Accounts, one: Awaited<ReturnType<typeof device>>) {
  const { account, task } = await queueOtherAccount(one);
  await one.sync.runAccount(account.id, true);
  server.rows.get(account.name)?.set(`tasks:${task.id}`, {
    kind: "tasks",
    id: task.id,
    data: { ...task, notes: "Changed independently", updatedAt: task.updatedAt + 1 },
    seq: ++server.revision,
  });
  return { account, task };
}

test("an unrelated pull during verification keeps both copies until the next sync", async () => {
  const { server, one, root, moved } = await setup();
  const { account, task } = await changeCalendarTask(server, one);
  const verification = pause();
  const download = server.files.download;
  server.files.download = async (input) => {
    await verification.wait();
    return download(input);
  };
  const transfer = one.sync.runAccount(one.destination, true);
  await verification.started;
  const pull = one.sync.runAccount(account.id, true);
  try {
    expect(await completesBeforeNextTurn(pull)).toBe(true);
    expect(one.workspace.task(task.id)?.notes).toBe("Changed independently");
  } finally {
    verification.resume();
    await Promise.all([transfer, pull]);
    server.files.download = download;
  }
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
  expect(server.rows.get("first")?.get(`projects:${root.id}`)?.data).toBeTruthy();
  expect((await one.store.loadDevice()).meta.some(({ move }) => move)).toBe(true);

  await one.sync.runAccount(one.destination, true);
  expect(one.workspace.project(root.id)).toBeUndefined();
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
  expect(one.workspace.task(task.id)?.notes).toBe("Changed independently");
  expect((await one.store.loadDevice()).meta.some(({ move }) => move)).toBe(false);
});

test("a failed move commit preserves an unrelated pull and retries after reopening", async () => {
  const { server, one, root, moved } = await setup();
  const { account, task } = await changeCalendarTask(server, one);
  const { meta, secrets } = await one.store.loadDevice();
  const marker = meta.find(({ move }) => move?.destination === one.destination);
  if (!marker) throw new Error("Move marker was not saved");
  const moveWrite = pause();
  const write = one.store.write.bind(one.store);
  one.store.write = async (...args) => {
    if (args[1]?.meta?.delete?.includes(marker.id)) {
      await moveWrite.wait();
      throw new Error("Could not commit move");
    }
    return write(...args);
  };
  let calendarRead = false;
  server.beforeRun = async ({ account: running }) => {
    if (running.id === account.id) calendarRead = true;
  };
  const transfer = one.sync.runAccount(one.destination, true);
  await moveWrite.started;
  const pull = one.sync.runAccount(account.id, true);
  try {
    expect(await completesBeforeNextTurn(pull)).toBe(false);
    expect(calendarRead).toBe(true);
  } finally {
    moveWrite.resume();
    await Promise.all([transfer, pull]);
    one.store.write = write;
  }
  expect(one.workspace.project(root.id)?.account).toBe(one.source);
  expect(one.workspace.task(task.id)?.notes).toBe("Changed independently");
  const saved = await one.store.loadDevice();
  expect(saved.meta).toContainEqual(marker);
  expect(saved.outbox).toEqual([]);
  expect(saved.secrets).toEqual(secrets);

  const reopened = await device(server, "reopened", one.store);
  await reopened.sync.runAll();
  expect(reopened.workspace.project(root.id)).toBeUndefined();
  expect(reopened.workspace.project(moved)?.account).toBe(one.destination);
  expect(reopened.workspace.task(task.id)?.notes).toBe("Changed independently");
  expect((await one.store.loadDevice()).meta.some(({ move }) => move)).toBe(false);
});

test("transfer verification opens the file with the destination's fresh attachment record", async () => {
  const { server, one, root, file, moved } = await setup();
  const copy = one.workspace.snapshot().attachments.find(({ id }) => id !== file.id);
  if (!copy) throw new Error("Missing copied attachment");
  const record = { kid: "destination-key", sealed: "destination-attachment" };
  const run = server.run.bind(server);
  server.run = async (input) => {
    const output = await run(input);
    if (input.account.id !== one.destination || input.meta.size) return output;
    const id = syncKey(one.destination, "attachments", copy.id);
    const metadata = output.meta.find((row) => row.id === id);
    if (!metadata) throw new Error("Missing verification metadata");
    metadata.attachmentRecord = record;
    output.meta.unshift({
      id: syncKey(one.source, "attachments", copy.id),
      seq: metadata.seq,
      attachmentRecord: { kid: "source-key", sealed: "source-attachment" },
    });
    return output;
  };
  const download = server.files.download;
  server.files.download = async (input) => {
    expect(input.account.id).toBe(one.destination);
    expect(input.attachmentRecord).toEqual(record);
    return download(input);
  };

  await one.sync.runAll();
  expect(one.workspace.project(root.id)).toBeUndefined();
  expect(one.workspace.project(moved)?.account).toBe(one.destination);
});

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
