import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MobileSchedule } from "@web/reminders/mobile";
import { type Notifier, Reminders } from "@web/reminders/reminders";
import { MemoryStore } from "@web/store/memory";
import { localDate } from "@web/views/dates";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);
afterEach(() => {
  rstest.unstubAllGlobals();
});

const notifier: Notifier = {
  permission: async () => "granted",
  request: async () => "granted",
  show: async () => undefined,
  listen: () => () => undefined,
};

function bridge(workspace: Workspace, actions: unknown[]) {
  const values = new Map<string, string>();
  const memory = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  rstest.stubGlobal("localStorage", memory);
  const schedules: { taskIds: string[]; alarms: string; occurrences: string }[] = [];
  let nextId = 0;
  let failAck = false;
  const ids = new Map<unknown, string>();
  const actionId = (item: unknown) => {
    const id = ids.get(item) ?? `action-${++nextId}`;
    ids.set(item, id);
    return id;
  };
  const acknowledge = (ackIds: string[]) => {
    if (failAck) throw new Error("App disconnected");
    const remaining = actions.filter((item) => !ackIds.includes(actionId(item)));
    actions.splice(0, actions.length, ...remaining);
  };
  const invoke = async (command: string, args: (typeof schedules)[number] & { ids: string[] }) => {
    if (command === "plugin:alarms|pending") {
      return { actions: actions.map((item) => ({ ...(item as object), id: actionId(item) })) };
    }
    if (command === "plugin:alarms|ack") return acknowledge(args.ids);
    if (command === "plugin:alarms|schedule") return schedules.push(args);
    throw new Error("Unexpected command");
  };
  rstest.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  const reminders = new Reminders(workspace, notifier);
  const schedule = new MobileSchedule(workspace, reminders, notifier);
  return {
    schedule,
    reminders,
    schedules,
    disconnectAck: () => {
      failAck = true;
    },
  };
}

test("a queued Android snooze cannot return after sync advances a recurring task beyond the schedule", async () => {
  const workspace = await Workspace.open(new MemoryStore());
  const due = { date: localDate(new Date(Date.now() + 86_400_000)), time: "10:00:00" };
  const task = await workspace.addTask({
    title: "Walk",
    due,
    recurrence: { rule: "FREQ=WEEKLY;INTERVAL=2", fromCompletion: false },
    reminders: [{ kind: "atDue" }],
  });
  const action = {
    taskId: task.id,
    action: "snooze",
    deadline: Date.now() + 15 * 60_000,
    at: Date.now(),
    occurrence: `${due.date}T10:00:00`,
  };
  const { schedule, reminders, schedules } = bridge(workspace, [action]);
  await schedule.schedule();
  const first = schedules.shift();
  expect(JSON.parse(first?.alarms ?? "[]")[0]).toMatchObject({
    taskId: task.id,
    occurrence: action.occurrence,
  });
  await schedule.drain();
  expect(reminders.snoozes()).toEqual([]);
  const other = await Workspace.open(new MemoryStore());
  await other.applyRemote({ tasks: { put: [task] } });
  await other.toggleTask(task.id);
  await workspace.applyRemote({ tasks: { put: other.getState().tasks } });
  const next = workspace.task(task.id)?.due;
  expect(next?.date).not.toBe(due.date);
  await schedule.schedule();
  expect(schedules).toHaveLength(1);
  expect(schedules[0]?.taskIds).toEqual([task.id]);
  expect(schedules[0]?.alarms).toBe("[]");
  expect(JSON.parse(schedules[0]?.occurrences ?? "{}")).toEqual({
    [task.id]: `${next?.date}T10:00:00`,
  });
  await schedule.drain();
  expect(reminders.snoozes()).toEqual([]);
});

test("a stale or duplicate Android Complete cannot advance the current occurrence", async () => {
  const store = new MemoryStore();
  const clock = () => new Date(2026, 11, 10, 10).getTime();
  const workspace = await Workspace.open(store, clock);
  const task = await workspace.addTask({
    title: "Water the plants",
    due: { date: "2026-12-10", time: "09:00:00" },
    recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
    reminders: [{ kind: "atDue" }],
  });
  const queued = { taskId: task.id, action: "complete", at: clock() };
  const old = { ...queued, occurrence: "2026-12-10T09:00:00" };
  const current = { ...queued, occurrence: "2026-12-11T09:00:00" };
  const actions = [old, queued];
  const { schedule } = bridge(workspace, actions);

  const other = await Workspace.open(new MemoryStore(), clock);
  await other.applyRemote({ tasks: { put: [task] } });
  await other.toggleTask(task.id);
  const synced = other.getState().tasks;
  await workspace.applyRemote({ tasks: { put: synced } });

  await schedule.drain();
  expect((await store.load()).tasks).toEqual(synced);

  actions.splice(0, actions.length, current, current, old);
  await other.toggleTask(task.id);
  await schedule.drain();
  expect((await store.load()).tasks).toEqual(other.getState().tasks);
});

test("a rejected Android completion does not discard the next queued action", async () => {
  const workspace = await Workspace.open(new MemoryStore());
  const due = { date: localDate(new Date(Date.now() + 86_400_000)), time: "10:00:00" };
  const parent = await workspace.addTask({
    title: "Plan the trip",
    due,
    reminders: [{ kind: "atDue" }],
  });
  const child = await workspace.addTask({ title: "Choose the date", parentId: parent.id });
  const other = await workspace.addTask({
    title: "Charge the phone",
    due,
    reminders: [{ kind: "atDue" }],
  });
  const at = Date.now();
  const actions = [
    { taskId: parent.id, action: "complete", at },
    { taskId: other.id, action: "complete", at },
  ];
  const { schedule, schedules } = bridge(workspace, actions);

  await schedule.drain();
  expect(workspace.task(parent.id)?.completedAt).toBeNull();
  expect(workspace.task(child.id)?.completedAt).toBeNull();
  expect(workspace.task(other.id)).toMatchObject({
    title: other.title,
    completedAt: expect.any(Number),
  });

  await schedule.schedule();
  expect(schedules.at(-1)?.taskIds).toEqual([parent.id]);
  expect(actions.map(({ taskId }) => taskId)).toEqual([parent.id]);
});

test("reopening after a lost alarm acknowledgement never completes the next recurrence", async () => {
  const store = new MemoryStore();
  const clock = () => new Date(2026, 11, 10, 10).getTime();
  const workspace = await Workspace.open(store, clock);
  const task = await workspace.addTask({
    title: "Water the plants",
    due: { date: "2026-12-10", time: "09:00:00" },
    recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
  });
  const actions = [
    { taskId: task.id, action: "complete", at: clock(), occurrence: "2026-12-10T09:00:00" },
  ];
  const first = bridge(workspace, actions);
  first.disconnectAck();
  await first.schedule.drain();
  expect(actions).toHaveLength(1);
  expect(workspace.task(task.id)?.due?.date).toBe("2026-12-11");

  const reopened = await Workspace.open(store, clock);
  await bridge(reopened, actions).schedule.drain();
  expect(actions).toHaveLength(0);
  expect(reopened.task(task.id)?.due?.date).toBe("2026-12-11");
});
