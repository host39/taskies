import { beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { DavxAdapter, davxState, type ProviderTask } from "@web/sync/davx";
import { Sync } from "@web/sync/engine";
import { Workspace } from "@web/workspace/workspace";

const list = { id: "list", account: "Work", name: "Trips", writable: true };

class Provider {
  rows = new Map<string, ProviderTask>();
  accessible = true;
  deny = false;
  lostReply = false;
  sequence = 100;

  constructor(readonly kind: "opentasks" | "jtx" = "opentasks") {}

  call = async <T>(command: string, input?: Record<string, unknown>): Promise<T> => {
    if (input?.provider !== this.kind || input?.account !== list.account) {
      throw new Error("Wrong provider or Android account");
    }
    if (this.deny) throw new Error("Android permission was revoked");
    if (command === "lists") return { lists: this.accessible ? [list] : [] } as T;
    if (input?.list !== list.id) throw new Error("Wrong task list");
    if (command === "tasks") return { tasks: structuredClone([...this.rows.values()]) } as T;
    if (command !== "write") throw new Error(`Unknown command ${command}`);
    const id = typeof input.id === "string" ? input.id : undefined;
    const current = id ? this.rows.get(id) : undefined;
    if (id && (!current || current.revision !== input.revision)) return { conflict: true } as T;
    if (!input.task) {
      if (id) this.rows.delete(id);
      return { conflict: false } as T;
    }
    const uid = typeof input.token === "string" ? input.token : undefined;
    const retry = !id && [...this.rows.values()].find((row) => row.uid === uid);
    if (retry) return { id: retry.id, conflict: false } as T;
    const newId = id ?? String(++this.sequence);
    this.rows.set(newId, {
      title: "",
      allDay: true,
      priority: 0,
      uid,
      ...current,
      ...input.task,
      id: newId,
      revision: String(++this.sequence),
    });
    if (this.lostReply) {
      this.lostReply = false;
      throw new Error("Android reply was lost after commit");
    }
    return { id: newId, conflict: false } as T;
  };

  edit(id: string, patch: Partial<ProviderTask>) {
    const current = this.rows.get(id);
    if (!current) throw new Error("Missing fixture task");
    this.rows.set(id, { ...current, ...patch, revision: String(++this.sequence) });
  }
}

async function connected(provider: Provider) {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const engine = await Sync.open(workspace, store, { davx: new DavxAdapter(provider.call) });
  const project = createProject({ name: list.name, order: 0 }, "project", 1);
  const account = await engine.addAccount(
    { kind: "davx", name: list.name, url: "", username: list.account, order: 0 },
    undefined,
    davxState(provider.kind, list, project.id),
    { projects: { put: [project] } }
  );
  return { workspace, store, project, engine, account, sync: () => engine.run(account.id) };
}

beforeAll(loadTestDomain);

describe("DAVx⁵ provider sync", () => {
  test("imports native tasks, writes notes, advances recurrence and syncs deletion", async () => {
    const provider = new Provider();
    provider.rows.set("4", {
      id: "4",
      uid: "remote-vtodo",
      revision: "1",
      title: "Book tickets",
      notes: "Seat 12",
      priority: 5,
      allDay: true,
      due: Date.UTC(2030, 1, 12),
      recurrence: "FREQ=DAILY",
    });
    const { workspace, sync, project } = await connected(provider);
    const task = workspace.snapshot().tasks.find((row) => row.projectId === project.id);
    expect(task).toMatchObject({
      title: "Book tickets",
      notes: "Seat 12",
      priority: 2,
      due: { date: "2030-02-12", time: null },
    });
    const id = task?.id ?? "";
    await workspace.updateTask(id, { notes: "Seat 16", estimateMinutes: 15 });
    await sync();
    expect(provider.rows.get("4")).toMatchObject({ notes: "Seat 16", uid: "remote-vtodo" });
    provider.edit("4", { title: "New title from jtx" });
    await sync();
    expect(workspace.task(id)).toMatchObject({
      title: "New title from jtx",
      notes: "Seat 16",
      estimateMinutes: 15,
    });

    await workspace.toggleTask(id);
    await sync();
    expect(provider.rows.get("4")).toMatchObject({
      due: Date.UTC(2030, 1, 13),
      recurrence: "FREQ=DAILY",
    });
    await workspace.deleteTask(id);
    await sync();
    expect(provider.rows.size).toBe(0);
  });

  test.each([
    ["a blank title", "", "Untitled Task"],
    ["an overlong title", "🌱".repeat(501), "🌱".repeat(500)],
  ])(
    "keeps %s valid locally without changing it on unrelated edits",
    async (_, title, displayed) => {
      const provider = new Provider();
      provider.rows.set("4", {
        id: "4",
        revision: "1",
        title,
        allDay: true,
        priority: 0,
      });
      const { workspace, store, sync } = await connected(provider);
      const task = workspace.snapshot().tasks[0];
      if (!task) throw new Error("Missing provider task");
      expect(task.title).toBe(displayed);
      expect((await Workspace.open(store)).task(task.id)?.title).toBe(displayed);

      await workspace.updateTask(task.id, { notes: "Bring a printout" });
      await sync();
      expect(provider.rows.get("4")).toMatchObject({ title, notes: "Bring a printout" });
      provider.edit("4", { title: "Bring the tickets" });
      await sync();
      expect(workspace.task(task.id)?.title).toBe("Bring the tickets");
    }
  );

  test("keeps floating jtx start dates separate from the due date time zone", async () => {
    const provider = new Provider("jtx");
    provider.rows.set("4", {
      id: "4",
      revision: "1",
      title: "Catch the train",
      allDay: false,
      priority: 0,
      start: new Date(2030, 1, 12, 8).getTime(),
      startAllDay: false,
      startTimezone: null,
      due: Date.UTC(2030, 1, 12, 9),
      dueAllDay: false,
      timezone: "Asia/Tokyo",
      dueTimezone: "Asia/Tokyo",
    });
    const { workspace, sync } = await connected(provider);
    const task = workspace.snapshot().tasks[0];
    if (!task) throw new Error("Provider task did not import");
    expect(task.start).toEqual({ date: "2030-02-12", time: "08:00:00" });
    expect(task.due).toEqual({ date: "2030-02-12", time: "18:00:00" });
    await workspace.updateTask(task.id, { start: { date: "2030-02-12", time: "09:00:00" } });
    await sync();
    expect(provider.rows.get("4")).toMatchObject({
      start: new Date(2030, 1, 12, 9).getTime(),
      startTimezone: null,
      due: Date.UTC(2030, 1, 12, 9),
      dueTimezone: "Asia/Tokyo",
    });
  });

  test("uses a stable insertion token when the provider commits and the reply is lost", async () => {
    const provider = new Provider();
    const { workspace, sync, store, project } = await connected(provider);
    const task = await workspace.addTask({ title: "Check bags", projectId: project.id });
    provider.lostReply = true;
    await sync();
    expect(provider.rows.size).toBe(1);
    expect((await store.loadDevice()).outbox).toHaveLength(1);
    await sync();
    expect(provider.rows.size).toBe(1);
    expect((await store.loadDevice()).outbox).toHaveLength(0);
    expect(
      workspace
        .snapshot()
        .tasks.filter((row) => row.projectId === project.id)
        .map(({ id }) => id)
    ).toEqual([task.id]);
  });

  test("keeps local attachments when Android removes their task and guards the linked project", async () => {
    const provider = new Provider();
    provider.rows.set("4", {
      id: "4",
      revision: "1",
      title: "Original",
      priority: 0,
      allDay: true,
    });
    const { workspace, sync, project } = await connected(provider);
    const task = workspace.snapshot().tasks[0];
    if (!task) throw new Error("Provider task did not import");
    const bytes = new TextEncoder().encode("Local only");
    await workspace.addAttachment(task.id, {
      name: "local.txt",
      type: "text/plain",
      bytes: bytes.buffer,
    });
    await expect(workspace.deleteProject(project.id)).rejects.toThrow(
      "Manage DAVx⁵ lists in Android"
    );
    expect(workspace.project(project.id)?.name).toBe(project.name);
    provider.rows.delete("4");
    await sync();
    expect(workspace.task(task.id)?.title).toBe("Original");
    expect(workspace.snapshot().attachments[0]?.name).toBe("local.txt");
  });

  test("keeps pending local edits when the provider is changed, removed, or denied", async () => {
    const provider = new Provider();
    provider.rows.set("4", {
      id: "4",
      revision: "1",
      title: "Original",
      priority: 0,
      allDay: true,
    });
    const { workspace, sync, store, engine, account } = await connected(provider);
    const task = workspace.snapshot().tasks[0];
    if (!task) throw new Error("Provider task did not import");
    await workspace.updateTask(task.id, { notes: "Local edit" });
    provider.edit("4", { notes: "Provider edit" });
    await sync();
    expect(provider.rows.get("4")?.notes).toBe("Provider edit");
    expect(workspace.task(task.id)?.notes).toBe("Local edit");
    expect((await store.loadDevice()).outbox).toHaveLength(1);

    provider.accessible = false;
    await sync();
    expect(engine.getState().status[account.id]?.status).toBe("error");
    expect(workspace.task(task.id)?.notes).toBe("Local edit");
    provider.accessible = true;
    provider.deny = true;
    await sync();
    expect((await store.loadDevice()).outbox).toHaveLength(1);
    expect(workspace.task(task.id)?.notes).toBe("Local edit");
  });
});
