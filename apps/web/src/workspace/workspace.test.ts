import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { MemoryStore } from "@web/store/memory";
import type { Change } from "@web/store/types";
import { loadTestDomain } from "@web/testing/domain";
import { INBOX, Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

class FlakyStore extends MemoryStore {
  fail = false;
  override async write(change: Change): Promise<void> {
    if (this.fail) {
      throw new Error("disk full");
    }
    await super.write(change);
  }
}

let store: FlakyStore;
let clock: number;
let workspace: Workspace;

beforeEach(async () => {
  store = new FlakyStore();
  clock = 100;
  let next = 0;
  workspace = await Workspace.open(
    store,
    () => clock++,
    () => `id-${++next}`
  );
});

describe("Workspace", () => {
  test("creates the Inbox once", async () => {
    expect(workspace.inbox().id).toBe(INBOX);
    const again = await Workspace.open(store);
    expect(again.getState().projects).toHaveLength(1);
  });

  test("adds tasks to the Inbox in order and persists them", async () => {
    await workspace.addTask({ title: "First" });
    await workspace.addTask({ title: "Second" });
    const stored = (await store.load()).tasks;
    expect(stored.map((task) => [task.title, task.projectId, task.order])).toEqual([
      ["First", INBOX, 0],
      ["Second", INBOX, 1],
    ]);
  });

  test("undo takes back a completion", async () => {
    const task = await workspace.addTask({ title: "Pay rent" });
    await workspace.toggleTask(task.id);
    expect(workspace.getState().undo?.label).toBe("Task completed");
    expect(workspace.task(task.id)?.completedAt).not.toBeNull();

    await workspace.undo();
    expect(workspace.task(task.id)?.completedAt).toBeNull();
    expect((await store.load()).tasks[0]?.completedAt).toBeNull();
  });

  test("deleting a project deletes its tasks, and undo restores both", async () => {
    const project = await workspace.addProject("Work");
    await workspace.addTask({ title: "Report", projectId: project.id });
    await workspace.deleteProject(project.id);
    expect(workspace.getState().tasks).toHaveLength(0);

    await workspace.undo();
    expect(workspace.project(project.id)?.name).toBe("Work");
    expect(workspace.getState().tasks.map((task) => task.title)).toEqual(["Report"]);
  });

  test("the Inbox cannot be deleted", async () => {
    await expect(workspace.deleteProject(INBOX)).rejects.toThrow("The Inbox cannot be deleted");
  });

  test("a failed write leaves memory unchanged and reports the error", async () => {
    const task = await workspace.addTask({ title: "Keep" });
    store.fail = true;
    await expect(workspace.updateTask(task.id, { title: "Lost" })).rejects.toThrow("disk full");
    expect(workspace.task(task.id)?.title).toBe("Keep");
    expect(workspace.getState().error).toBe("Could not save: disk full");
  });

  test("domain validation errors reach the caller and change nothing", async () => {
    await expect(workspace.addTask({ title: "   " })).rejects.toThrow("title: must not be empty");
    expect(workspace.getState().tasks).toHaveLength(0);
  });
});
