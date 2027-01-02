import { beforeAll, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { IndexedDbStore } from "@web/store/indexeddb";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";
import "fake-indexeddb/auto";

beforeAll(loadTestDomain);

const definition = {
  kind: "taskies",
  name: "Test",
  url: "https://example.invalid",
  order: 0,
} as const;

const acknowledge: Adapter = {
  async run({ account, changes }) {
    return {
      state: account.state,
      remote: {},
      meta: changes.map(({ entry }) => ({ id: entry.id, seq: 7 })),
      done: changes.map(({ entry }) => entry.id),
      accepted: new Set(changes.map(({ entry }) => entry.id)),
      warnings: [],
    };
  },
};

test("another tab's new records must be reviewed before a section is deleted", async () => {
  const name = "reviewed-section-deletion";
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  try {
    const workspace = await Workspace.open(first);
    const project = await workspace.addProject("Trip");
    const section = await workspace.addSection(project.id, "Travel");
    const task = await workspace.addTask({
      title: "Tickets",
      projectId: project.id,
      sectionId: section.id,
    });
    const anotherTab = await Workspace.open(second);
    const reviewed = workspace.planDeletion({ kind: "section", id: section.id });

    const bytes = new TextEncoder().encode("saved in the second tab");
    const file = await anotherTab.addAttachment(task.id, {
      name: "tickets.txt",
      type: "text/plain",
      bytes: bytes.buffer,
    });
    const lateTask = await anotherTab.addTask({
      title: "Hotel",
      projectId: project.id,
      sectionId: section.id,
    });
    const time = await anotherTab.addEntry({
      taskId: lateTask.id,
      startedAt: Date.now() - 300_000,
      minutes: 1,
    });
    const before = await first.load();
    const revised = await workspace.deletePlan(reviewed);
    expect(await first.load()).toEqual(before);
    expect(revised?.change).toMatchObject({
      attachments: { delete: [file.id] },
      tasks: { delete: [task.id, lateTask.id].sort() },
      timeEntries: { delete: [time.id] },
    });
    if (!revised) throw new Error("Expected a revised deletion plan");

    const write = first.write.bind(first);
    first.write = async (...args) => {
      first.write = write;
      await anotherTab.addAttachment(lateTask.id, {
        name: "hotel.txt",
        type: "text/plain",
        bytes: bytes.buffer,
      });
      return write(...args);
    };
    const finalPlan = await workspace.deletePlan(revised);
    const saved = await first.load();
    expect(saved.sections).toEqual(before.sections);
    expect(saved.tasks).toEqual(before.tasks);
    expect(saved.attachments).toHaveLength(2);
    expect(finalPlan?.change.attachments?.delete).toHaveLength(2);
    if (!finalPlan) throw new Error("Expected the transaction to recheck the deletion plan");

    await workspace.deletePlan(finalPlan);
    const after = await first.load();
    expect(after.sections).toEqual([]);
    expect(after.tasks).toEqual([]);
    expect(after.attachments).toEqual([]);
    expect(after.timeEntries).toEqual([]);
    await workspace.undo();
    expect(await first.load()).toEqual(saved);
    expect(await (await first.getBlob(file.id))?.arrayBuffer()).toEqual(bytes.buffer);
  } finally {
    first.close();
    second.close();
  }
});

test("a stale tab cannot add a subtask after the parent was deleted", async () => {
  const name = "stale-subtask-parent-deleted";
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  const workspace = await Workspace.open(first);
  const sync = await Sync.open(workspace, first, { taskies: acknowledge });
  const account = await sync.addAccount(definition, "test-token");
  const project = await workspace.addProject({ name: "Trip", account: account.id });
  const parent = await workspace.addTask({ title: "Tickets", projectId: project.id });
  await sync.run(account.id);
  const anotherTab = await Workspace.open(second);
  const otherSync = await Sync.open(anotherTab, second, { taskies: acknowledge });
  try {
    await workspace.deleteTask(parent.id);
    expect(anotherTab.task(parent.id)).toBeDefined();
    const outbox = (await first.loadDevice()).outbox;
    expect(outbox).toMatchObject([{ kind: "tasks", record: parent.id, was: { id: parent.id } }]);
    await expect(
      anotherTab.addTask({ title: "Draft child", parentId: parent.id }, { newLabels: ["travel"] })
    ).rejects.toThrow("A record changed in another tab");
    expect(anotherTab.getState().tasks.some(({ parentId }) => parentId === parent.id)).toBe(false);
    expect((await first.load()).tasks).toEqual([]);
    expect((await first.load()).labels).toEqual([]);
    expect((await second.loadDevice()).outbox).toEqual(outbox);
  } finally {
    otherSync.stop();
    sync.stop();
    first.close();
    second.close();
  }
});

test("a parent deletion rechecks subtasks saved after the initial review", async () => {
  const name = "subtask-saved-before-parent-deleted";
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  try {
    const workspace = await Workspace.open(first);
    const parent = await workspace.addTask({ title: "Tickets" });
    const anotherTab = await Workspace.open(second);
    const reviewed = workspace.planDeletion({ kind: "task", id: parent.id });
    const child = await anotherTab.addTask({ title: "Check seats", parentId: parent.id });
    const revised = await workspace.deletePlan(reviewed);
    const reviewedIds = [parent.id, child.id].sort();
    expect((await first.load()).tasks.map(({ id }) => id).sort()).toEqual(reviewedIds);
    expect(revised?.change.tasks?.delete).toEqual(reviewedIds);
    if (!revised) throw new Error("Expected a revised deletion plan");
    await workspace.deletePlan(revised);
    expect((await second.load()).tasks).toEqual([]);
  } finally {
    first.close();
    second.close();
  }
});

test("adding a subtask rejects a parent changed during the write", async () => {
  const name = "subtask-during-parent-move";
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  try {
    const workspace = await Workspace.open(first);
    const parent = await workspace.addTask({ title: "Tickets" });
    const target = await workspace.addProject("Travel");
    const anotherTab = await Workspace.open(second);
    const write = second.write.bind(second);
    second.write = async (...args) => {
      second.write = write;
      await workspace.moveTask(parent.id, { projectId: target.id });
      return write(...args);
    };
    await expect(anotherTab.addTask({ title: "Draft child", parentId: parent.id })).rejects.toThrow(
      "A record changed in another tab"
    );
    expect((await first.load()).tasks).toMatchObject([{ id: parent.id, projectId: target.id }]);
  } finally {
    first.close();
    second.close();
  }
});

test.each(["task", "section", "project"] as const)(
  "deleting a nested %s after a top-level account move requires a reload",
  async (kind) => {
    const db = `reviewed-moved-${kind}`;
    const first = await IndexedDbStore.open(db);
    const second = await IndexedDbStore.open(db);
    try {
      const older = await Workspace.open(first);
      await Sync.open(older, first, { taskies: acknowledge });
      const project = await older.addProject("Trip");
      const child = await older.addProject({ name: "Travel", parentId: project.id });
      const section = await older.addSection(child.id, "Saturday");
      const task = await older.addTask({
        title: "Tickets",
        projectId: child.id,
        sectionId: section.id,
      });
      const target = { kind, id: { task: task.id, section: section.id, project: child.id }[kind] };
      const reviewed = older.planDeletion(target);

      const other = await Workspace.open(second);
      const sync = await Sync.open(other, second, { taskies: acknowledge });
      const account = await sync.addAccount(definition, "test-token");
      expect(await other.moveToAccount(project.id, account.id)).toBe(project.id);
      await other.applyRemote({ projects: { put: [{ ...child, account: null }] } });
      await sync.run(account.id);
      const pendingTaskId = syncKey(account.id, "tasks", task.id);
      expect((await second.loadDevice()).outbox).toEqual([]);
      expect((await second.loadDevice()).meta).toContainEqual({ id: pendingTaskId, seq: 7 });
      const before = await first.load();
      expect(before.projects.find(({ id }) => id === child.id)?.account ?? null).toBeNull();

      await expect(older.deletePlan(reviewed)).rejects.toThrow("Reload Taskies before deleting");
      expect(await first.load()).toEqual(before);
      expect((await first.loadDevice()).outbox).toEqual([]);

      const reloaded = await Workspace.open(first);
      await Sync.open(reloaded, first, { taskies: acknowledge });
      const plan = reloaded.planDeletion(target);
      expect(plan.account).toBe(account.id);
      await reloaded.deletePlan(plan);
      expect((await first.load()).tasks).toEqual([]);
      const tombstones = [{ id: pendingTaskId, was: { id: task.id } }];
      if (kind !== "task") {
        tombstones.push({
          id: syncKey(account.id, "sections", section.id),
          was: { id: section.id },
        });
      }
      if (kind === "project") {
        tombstones.push({ id: syncKey(account.id, "projects", child.id), was: { id: child.id } });
      }
      expect((await first.loadDevice()).outbox).toMatchObject(
        tombstones.sort((a, b) => a.id.localeCompare(b.id))
      );
    } finally {
      first.close();
      second.close();
    }
  }
);

test("deletion uses the shared role last saved by another tab", async () => {
  const first = await IndexedDbStore.open("reviewed-shared-task");
  const second = await IndexedDbStore.open("reviewed-shared-task");
  try {
    const older = await Workspace.open(first);
    const sync = await Sync.open(older, first, { taskies: acknowledge });
    const account = await sync.addAccount(definition, "test-token");
    const project = await older.addProject({ name: "Trip", account: account.id });
    const task = await older.addTask({ title: "Tickets", projectId: project.id });
    await sync.run(account.id);
    const reviewed = older.planDeletion({ kind: "task", id: task.id });

    const other = await Workspace.open(second);
    const reader = await Sync.open(other, second, {
      taskies: {
        async run(input, sent) {
          return {
            ...(await acknowledge.run(input, sent)),
            state: { shares: { [project.id]: { role: "viewer", owner: "other" } } },
          };
        },
      },
    });
    await reader.run(account.id);
    expect((await first.loadDevice()).accounts[0]?.state).toMatchObject({
      shares: { [project.id]: { role: "viewer" } },
    });

    await expect(older.deletePlan(reviewed)).rejects.toThrow("You can only view this list.");
    expect((await first.load()).tasks).toContainEqual(task);
    expect((await first.loadDevice()).outbox).toEqual([]);
  } finally {
    first.close();
    second.close();
  }
});
