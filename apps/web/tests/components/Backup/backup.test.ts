import { beforeAll, describe, expect, test } from "@rstest/core";
import { exportBackup, openBackup, planImport } from "@taskies/wasm/backup";
import { loadTestBackup, loadTestDomain } from "@test/domain";
import { collectionName, collectionOrder, formatSize } from "@web/components/Backup/backup";
import { MemoryStore } from "@web/store/memory";
import { INBOX, Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestBackup();
});

async function filled(): Promise<{ workspace: Workspace; store: MemoryStore }> {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const project = await workspace.addProject("Widgets");
  const label = await workspace.addLabel("errands");
  const section = await workspace.addSection(project.id, "Later");
  const parent = await workspace.addTask({
    title: "Plan launch",
    projectId: project.id,
    sectionId: section.id,
    labels: [label.id],
    priority: 1,
  });
  await workspace.addTask({ title: "Book venue", parentId: parent.id });
  await workspace.addTask({
    title: "Water plants",
    due: { date: "2026-12-04", time: null },
    recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
  });
  await workspace.addFilter({ name: "Urgent", query: "p1" });
  return { workspace, store };
}

describe("backup export", () => {
  test("leaves out accounts, secrets, the outbox, sync meta and project accounts", async () => {
    const store = new MemoryStore();
    const workspace = await Workspace.open(store);
    const project = await workspace.addProject({ name: "Synced", account: "account-1" });
    await store.write(
      {},
      {
        secrets: { put: [{ id: "account-1", secret: "token-xyz" }] },
        meta: { put: [{ id: "account-1|projects|x", seq: 4 }] },
      }
    );
    const bytes = exportBackup(workspace.snapshot(), { app: "test", now: Date.now() });
    const { data, manifest } = openBackup(bytes);
    expect(Object.keys(manifest.counts).sort()).not.toContain("secrets");
    const exported = data.projects.find((row) => row.id === project.id);
    expect(exported?.name).toBe("Synced");
    expect(exported?.account ?? null).toBeNull();
  });
});

describe("backup import", () => {
  test("a backup replaces everything in one write and restores the same data", async () => {
    const { workspace: source } = await filled();
    const bytes = exportBackup(source.snapshot(), { app: "test", now: Date.now() });

    const store = new MemoryStore();
    const target = await Workspace.open(store);
    await target.addTask({ title: "Only here" });
    let writes = 0;
    const write = store.write.bind(store);
    store.write = async (...args) => {
      writes += 1;
      return write(...args);
    };

    const { data } = openBackup(bytes);
    const plan = planImport(data, target.snapshot(), { mode: "replace", now: 1, inbox: INBOX });
    await target.importBackup(plan.change);

    expect(writes).toBe(1);
    expect(target.snapshot()).toEqual(source.snapshot());
    expect(await store.load()).toEqual(source.snapshot());
    expect(target.getState().undo?.label).toBe("Backup imported");

    await target.undo();
    expect(target.getState().tasks.map((task) => task.title)).toEqual(["Only here"]);
  });

  test("a valid backup replaces a damaged Inbox on this device", async () => {
    const { workspace: source } = await filled();
    const { data } = openBackup(exportBackup(source.snapshot(), { app: "test", now: Date.now() }));
    const store = new MemoryStore();
    await store.write({ projects: { put: [{ ...source.inbox(), name: "" }] } });
    const target = await Workspace.open(store, () => source.inbox().createdAt + 1);
    expect(target.quarantined("projects", INBOX)).toBe(true);

    const plan = planImport(data, target.snapshot(), { mode: "replace", now: 1, inbox: INBOX });
    expect(plan.change.projects?.put).toContainEqual(source.inbox());
    await target.importBackup(plan.change);

    expect((await store.load()).projects).toContainEqual(source.inbox());
    expect(target.quarantined("projects", INBOX)).toBe(false);
    expect(target.snapshot()).toEqual(source.snapshot());
  });

  test("merging the same backup twice changes nothing the second time", async () => {
    const { workspace: source } = await filled();
    const bytes = exportBackup(source.snapshot(), { app: "test", now: Date.now() });
    const target = await Workspace.open(new MemoryStore());
    const { data } = openBackup(bytes);

    const first = planImport(data, target.snapshot(), { mode: "merge", now: 1, inbox: INBOX });
    await target.importBackup(first.change);
    expect(target.getState().tasks).toHaveLength(3);
    expect(target.getState().projects.filter((project) => project.inbox)).toHaveLength(1);

    const second = planImport(data, target.snapshot(), { mode: "merge", now: 2, inbox: INBOX });
    expect(second.report.collections.tasks?.skipped).toBe(3);
    expect(second.change.tasks.put).toHaveLength(0);
  });

  test("merging a backup preserves task reminders when the target has different defaults", async () => {
    const { workspace: source } = await filled();
    const due = { date: "2026-12-24", time: "09:00:00" };
    await source.addTask({
      title: "Reminder from backup",
      due,
      reminders: [{ kind: "beforeDue", minutes: 30 }],
      reminderMode: "fiveTimes",
    });
    const bytes = exportBackup(source.snapshot(), { app: "test", now: 1 });
    const { data } = openBackup(bytes);
    const store = new MemoryStore();
    const target = await Workspace.open(store);
    await target.setDefaults({ reminders: [{ kind: "atDue" }], reminderMode: "nonstop" });

    const plan = planImport(data, target.snapshot(), { mode: "merge", now: 2, inbox: INBOX });
    await target.importBackup(plan.change);

    const restored = await store.load();
    for (const original of data.tasks) {
      expect(restored.tasks.find((task) => task.id === original.id)).toMatchObject({
        title: original.title,
        due: original.due,
        notes: original.notes,
      });
      const task = restored.tasks.find((task) => task.id === original.id);
      expect(task?.reminders).toEqual(original.reminders);
      expect(task?.reminderMode).toEqual(original.reminderMode);
    }
  });

  test("a failed write leaves the data as it was", async () => {
    const { workspace: source } = await filled();
    const store = new MemoryStore();
    const target = await Workspace.open(store);
    const before = target.snapshot();
    store.write = async () => {
      throw new Error("disk full");
    };
    const plan = planImport(source.snapshot(), before, { mode: "replace", now: 1, inbox: INBOX });
    await expect(target.importBackup(plan.change)).rejects.toThrow("disk full");
    expect(target.snapshot()).toEqual(before);
  });
});

describe("backup labels", () => {
  test("names and orders collections for people", () => {
    expect(collectionOrder(["tasks", "zebras", "projects", "views"])).toEqual([
      "projects",
      "tasks",
      "views",
      "zebras",
    ]);
    expect(collectionName("views")).toBe("View settings");
    expect(collectionName("zebras")).toBe("Zebras");
    expect(formatSize(2048)).toBe("2 KB");
  });
});
