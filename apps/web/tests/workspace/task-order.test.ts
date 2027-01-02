import { beforeAll, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { type DragData, drop } from "@web/views/drag";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

const drag = (id: string): DragData => ({ type: "task", id, label: id });

test("a drop separates tied neighbors without changing another sibling group and can be undone", async () => {
  const store = new MemoryStore();
  let next = 0;
  const workspace = await Workspace.open(
    store,
    () => next + 1,
    () => `task-${++next}`
  );
  const first = await workspace.addTask({ title: "First", order: 0 });
  const third = await workspace.addTask({ title: "Third", order: 0 });
  const child = await workspace.addTask({ title: "Child", parentId: third.id, order: 9 });
  const moved = await workspace.addTask({ title: "Moved", order: 2 });
  const operation = drop(workspace.getState(), drag(moved.id), drag(third.id), false);
  if (operation?.kind !== "task") throw new Error("Missing task drop");
  await workspace.moveTask(operation.id, operation.placement);

  const read = async () => {
    const { tasks } = await store.load();
    return new Map(tasks.map((task) => [task.id, task.order]));
  };
  expect(await read()).toEqual(
    new Map([
      [first.id, 0],
      [moved.id, 1],
      [third.id, 2],
      [child.id, 9],
    ])
  );
  await workspace.undo();
  expect(await read()).toEqual(
    new Map([
      [first.id, 0],
      [third.id, 0],
      [child.id, 9],
      [moved.id, 2],
    ])
  );
});

test("renumbering a destination sibling does not transfer its uncached file", async () => {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const target = await workspace.addProject({ name: "Remote", account: "account" });
  const first = await workspace.addTask({ title: "First", projectId: target.id, order: 0 });
  const last = await workspace.addTask({ title: "Last", projectId: target.id, order: 0 });
  const [left, right] = [first, last].sort((a, b) => (a.id < b.id ? -1 : 1));
  const attachment = {
    id: "uncached",
    taskId: right.id,
    name: "remote.txt",
    mimeType: "text/plain",
    size: 2,
    sha256: "0".repeat(64),
    createdAt: 1,
    updatedAt: 1,
  };
  await workspace.applyRemote({ attachments: { put: [attachment] } });
  const moved = await workspace.addTask({ title: "Moved" });
  const operation = drop(workspace.getState(), drag(moved.id), drag(right.id), false);
  if (operation?.kind !== "task") throw new Error("Missing task drop");
  await workspace.moveTask(operation.id, operation.placement);

  const saved = await store.load();
  const ordered = saved.tasks.sort((a, b) => a.order - b.order);
  expect(ordered.map((row) => row.id)).toEqual([left.id, moved.id, right.id]);
  expect(ordered.map((row) => row.projectId)).toEqual([target.id, target.id, target.id]);
  expect(saved.attachments).toEqual([attachment]);
  expect(await workspace.blob(attachment.id)).toBeUndefined();
});
