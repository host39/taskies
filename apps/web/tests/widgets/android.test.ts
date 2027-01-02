import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { AndroidWidgets } from "@web/widgets/android";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);
afterEach(() => {
  rstest.unstubAllGlobals();
});

const clock = () => new Date(2026, 11, 10, 10).getTime();
type Tick = { id: string; taskId: string; occurrence?: string };
type Capture = { id: string; text: string; at: number };

function bridge(pending: Tick[], captured: Capture[]) {
  let failAck = false;
  const acknowledge = (queue: Array<Tick | Capture>, ids: string[]) => {
    if (failAck) throw new Error("App disconnected");
    const remaining = queue.filter(({ id }) => !ids.includes(id));
    queue.splice(0, queue.length, ...remaining);
  };
  const invoke = async (command: string, args: { ids: string[] }) => {
    if (command === "plugin:widgets|pending") return { items: pending };
    if (command === "plugin:widgets|captured") return { items: captured };
    if (command === "plugin:widgets|ack_pending") return acknowledge(pending, args.ids);
    if (command === "plugin:widgets|ack_captured") return acknowledge(captured, args.ids);
    throw new Error("Unexpected command");
  };
  rstest.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  return {
    disconnectAck: () => {
      failAck = true;
    },
  };
}

test("completes open tasks once and acknowledges missing or completed tasks", async () => {
  const workspace = await Workspace.open(new MemoryStore(), clock);
  const open = await workspace.addTask({ title: "Open" });
  const done = await workspace.addTask({ title: "Done" });
  await workspace.toggleTask(done.id);
  const pending = [open.id, open.id, done.id, "gone"].map((taskId, index) => ({
    id: `tick-${index}`,
    taskId,
  }));
  bridge(pending, []);

  await new AndroidWidgets(workspace).drain();

  expect(pending).toEqual([]);
  expect(workspace.task(open.id)?.completedAt).toBe(clock());
  expect(workspace.task(done.id)?.completedAt).toBe(clock());
});

test("replaying a tick after a lost acknowledgement preserves the next occurrence", async () => {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store, clock);
  const task = await workspace.addTask({
    title: "Water plants",
    due: { date: "2026-12-10", time: "09:00:15" },
    recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
  });
  const pending = [{ id: "tick", taskId: task.id, occurrence: "2026-12-10T09:00:15" }];
  bridge(pending, []).disconnectAck();
  await new AndroidWidgets(workspace).drain();
  expect(pending).toHaveLength(1);
  const next = { date: "2026-12-11", time: "09:00:15" };
  expect(workspace.task(task.id)).toMatchObject({ due: next, completedAt: null });

  bridge(pending, []);
  const reopened = await Workspace.open(store, clock);
  await new AndroidWidgets(reopened).drain();
  expect(reopened.task(task.id)).toMatchObject({ due: next, completedAt: null });
  expect(pending).toEqual([]);
});

test("keeps a failed capture pending while another is saved once across restart", async () => {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store, clock);
  const write = store.write.bind(store);
  store.write = (...args) => {
    if (args[0].tasks?.put?.some(({ id }) => id === "try-again")) {
      return Promise.reject(new Error("Cannot save this task"));
    }
    return write(...args);
  };
  const blocked = { id: "try-again", text: "First capture", at: clock() };
  const captured = [blocked, { id: "save-now", text: "Second capture", at: clock() }];
  bridge([], captured).disconnectAck();
  await new AndroidWidgets(workspace).drain();
  expect(captured).toHaveLength(2);
  expect((await store.load()).tasks.map(({ id }) => id)).toEqual(["save-now"]);

  bridge([], captured);
  const reopened = await Workspace.open(store, clock);
  await new AndroidWidgets(reopened).drain();
  expect(captured).toEqual([blocked]);
  expect((await store.load()).tasks.map(({ id }) => id)).toEqual(["save-now"]);

  store.write = write;
  await new AndroidWidgets(reopened).drain();
  expect(captured).toEqual([]);
  expect((await store.load()).tasks.map(({ id }) => id).sort()).toEqual(["save-now", "try-again"]);
});
