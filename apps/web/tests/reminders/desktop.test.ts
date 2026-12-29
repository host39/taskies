import { beforeAll, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { DesktopSnoozes } from "@web/reminders/desktop";
import { type Memory, type Notifier, Reminders, type Ring } from "@web/reminders/reminders";
import { MemoryStore } from "@web/store/memory";
import { DESKTOP_SNOOZES, type DeviceChange, type StoredSnooze } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

const legacyKey = "taskies.reminders.snoozes";
const due = { date: "2026-12-10", time: "10:00:00" };
const before = new Date(2026, 11, 10, 9, 59).getTime();
const pressed = new Date(2026, 11, 10, 10).getTime();
const until = "2026-12-10T10:15:00";

function memory(initial: StoredSnooze[] = []): Memory {
  const values = new Map([[legacyKey, JSON.stringify(initial)]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

class FaultingStore extends MemoryStore {
  blocked = false;

  override async write(change: Parameters<MemoryStore["write"]>[0], device: DeviceChange = {}) {
    if (this.blocked && device.meta?.put?.some((row) => row.id === DESKTOP_SNOOZES)) {
      throw new Error("SQLite refused the snooze write");
    }
    await super.write(change, device);
  }
}

async function reminderFixture(store = new FaultingStore(), recurring = true) {
  let clock = before;
  const workspace = await Workspace.open(
    store,
    () => clock,
    () => "test-task"
  );
  const task = await workspace.addTask({
    title: "Water the plants",
    notes: "Before editing",
    due,
    recurrence: recurring ? { rule: "FREQ=DAILY", fromCompletion: false } : undefined,
    reminders: [{ kind: "atDue" }],
    reminderMode: "nonstop",
  });
  const rings: Ring[] = [];
  const sounding = new Set<string>();
  const sound = {
    start: (id: string) => {
      sounding.add(id);
    },
    stop: (id: string) => {
      sounding.delete(id);
    },
  };
  const notifier: Notifier = {
    permission: async () => "granted",
    request: async () => "granted",
    show: async (ring) => {
      rings.push(ring);
    },
    listen: () => () => undefined,
  };
  const web = memory();
  const desktop = await DesktopSnoozes.open(store, web);
  const reminders = new Reminders(workspace, notifier, () => clock, web, sound, undefined, desktop);
  await reminders.check();
  clock = pressed;
  await reminders.check();
  return {
    store,
    workspace,
    task,
    rings,
    sounding,
    reminders,
    notifier,
    check: async (at: number) => {
      clock = at;
      await reminders.check();
    },
  };
}

test("an acknowledged snooze survives reopening without WebKit storage", async () => {
  const { store, task, reminders, sounding, notifier } = await reminderFixture();
  expect(sounding.has(task.id)).toBe(true);
  await reminders.handle(task.id, "snooze", pressed);
  expect(sounding.has(task.id)).toBe(false);
  const record = (await store.loadDevice()).meta.find((row) => row.id === DESKTOP_SNOOZES);
  expect(record?.desktopSnoozes).toEqual([
    { taskId: task.id, until, deadline: pressed + 15 * 60_000, occurrence: due },
  ]);

  const otherMemory = memory();
  const reopened = new Reminders(
    await Workspace.open(store),
    notifier,
    () => pressed + 60_000,
    otherMemory,
    undefined,
    undefined,
    await DesktopSnoozes.open(store, otherMemory)
  );
  expect(reopened.next()).toBe(until);
  expect(otherMemory.getItem(legacyKey)).toBe("[]");
});

test("a failed snooze stays retryable with the original deadline and task edits still work", async () => {
  const { store, workspace, task, reminders, sounding, check } = await reminderFixture();
  store.blocked = true;
  await expect(reminders.handle(task.id, "snooze", pressed)).rejects.toThrow("refused the snooze");
  expect(sounding.has(task.id)).toBe(true);
  expect(reminders.snoozes()).toEqual([]);
  expect((await store.loadDevice()).meta).toEqual([]);
  await workspace.updateTask(task.id, { notes: "Saved during the snooze failure" });
  expect((await store.load()).tasks[0]?.notes).toBe("Saved during the snooze failure");

  store.blocked = false;
  await check(pressed + 2 * 60_000);
  expect(reminders.snoozes()).toEqual([
    { taskId: task.id, until, deadline: pressed + 15 * 60_000, occurrence: due },
  ]);
  expect(sounding.has(task.id)).toBe(false);
});

test("a retry that commits after its deadline rings the saved snooze without shifting it", async () => {
  const { store, task, reminders, rings, check } = await reminderFixture();
  store.blocked = true;
  await expect(reminders.handle(task.id, "snooze", pressed)).rejects.toThrow("refused the snooze");
  await check(pressed + 16 * 60_000);
  expect(rings.map(({ alarm }) => alarm.reason.kind)).toEqual(["due", "due"]);
  store.blocked = false;
  await check(pressed + 17 * 60_000);
  expect(rings[2]?.alarm).toMatchObject({ taskId: task.id, at: until, reason: { kind: "snooze" } });
});

test("quiet hours keep an expired desktop snooze retry until it can ring", async () => {
  const { store, workspace, task, reminders, rings, check } = await reminderFixture();
  store.blocked = true;
  await expect(reminders.handle(task.id, "snooze", pressed)).rejects.toThrow("refused the snooze");
  await check(pressed + 16 * 60_000);

  await workspace.setQuietHours({ start: "10:05:00", end: "10:30:00" });
  store.blocked = false;
  await check(pressed + 20 * 60_000);
  expect(rings.map(({ alarm }) => alarm.reason.kind)).toEqual(["due", "due"]);

  await check(pressed + 30 * 60_000);
  expect(rings[2]?.alarm).toMatchObject({
    taskId: task.id,
    at: "2026-12-10T10:30:00",
    reason: { kind: "snooze" },
  });
});

test("a pending action for an older occurrence cannot defer the next one", async () => {
  const { store, workspace, task, reminders, check, rings } = await reminderFixture();
  store.blocked = true;
  await expect(reminders.handle(task.id, "snooze", pressed)).rejects.toThrow("refused the snooze");
  await workspace.toggleTask(task.id);
  store.blocked = false;
  await check(pressed + 60_000);
  // At this point a still-visible notification from the original occurrence can also be clicked.
  await reminders.handle(task.id, "snooze", pressed + 60_000, false, `2026-12-10T${due.time}`);
  expect(reminders.snoozes()).toEqual([]);
  expect((await store.loadDevice()).meta).toEqual([]);
  await check(new Date(2026, 11, 11, 10).getTime());
  expect(rings.map((ring) => ring.alarm.at)).toEqual([
    "2026-12-10T10:00:00",
    "2026-12-11T10:00:00",
  ]);
});

test("migrates the same legacy snooze once and preserves its data if the write fails", async () => {
  const store = new FaultingStore();
  const saved = [{ taskId: "task", until, occurrence: due }];
  const legacy = memory(saved);
  store.blocked = true;
  const desktop = await DesktopSnoozes.open(store, legacy);
  expect(desktop.read()).toEqual(saved);
  expect(legacy.getItem(legacyKey)).toBe(JSON.stringify(saved));
  expect((await store.loadDevice()).meta).toEqual([]);

  store.blocked = false;
  await desktop.update((values) => values);
  expect(legacy.getItem(legacyKey)).toBe("[]");
  expect((await DesktopSnoozes.open(store, memory())).read()).toEqual(saved);
  // Once a row exists, old browser data is not reimported, even after the last snooze is removed.
  await desktop.update(() => []);
  expect((await DesktopSnoozes.open(store, memory(saved))).read()).toEqual([]);
});

test("desktop snooze metadata stays local across sync and account removal", async () => {
  const { store, workspace, task, reminders } = await reminderFixture();
  await reminders.handle(task.id, "snooze", pressed);
  const account = {
    id: "calendar",
    kind: "caldav" as const,
    name: "Calendar",
    url: "https://calendar.example.test",
    username: "sam",
    order: 0,
    state: null,
    createdAt: 1,
    updatedAt: 1,
  };
  await store.write(
    {},
    { accounts: { put: [account] }, secrets: { put: [{ id: account.id, secret: "fake" }] } }
  );
  const syncedMeta: string[][] = [];
  const sync = await Sync.open(workspace, store, {
    caldav: {
      run: async ({ meta }) => {
        syncedMeta.push([...meta.keys()]);
        return { state: null, remote: {}, meta: [], done: [], warnings: [] };
      },
    },
  });
  await sync.run(account.id, true);
  expect(syncedMeta).toEqual([[]]);
  await sync.removeAccount(account.id, true);
  expect((await store.loadDevice()).meta.map((row) => row.id)).toEqual([DESKTOP_SNOOZES]);
  expect(JSON.stringify(workspace.snapshot())).not.toContain(until);
});

test("Snooze Options only acknowledges the exact notice after saving its deadline", async () => {
  const { store, task, reminders, sounding, notifier, check } = await reminderFixture();
  const acknowledged: string[] = [];
  notifier.acknowledgeSnooze = async (id) => {
    const row = (await store.loadDevice()).meta.find(({ id }) => id === DESKTOP_SNOOZES);
    expect(row?.desktopSnoozes).toEqual([
      {
        taskId: task.id,
        until: "2026-12-10T11:00:00",
        deadline: pressed + 60 * 60_000,
        occurrence: due,
      },
    ]);
    acknowledged.push(id);
  };
  const requests: Parameters<Reminders["chooseSnooze"]>[0][] = [];
  reminders.onSnoozeOptions((request) => requests.push(request));

  await reminders.handle(task.id, "snooze-options", pressed, false, "2026-12-10T10:00:00", "57");
  expect(sounding.has(task.id)).toBe(true);
  expect(acknowledged).toEqual([]);
  const request = requests[0];
  expect(request?.notificationId).toBe("57");
  if (!request) throw new Error("The notification did not open a chooser");

  store.blocked = true;
  await expect(reminders.chooseSnooze(request, { kind: "oneHour" })).rejects.toThrow("refused");
  store.blocked = false;
  await check(pressed);
  expect(reminders.snoozes()).toEqual([]);
  expect(acknowledged).toEqual([]);

  await reminders.chooseSnooze(request, { kind: "oneHour" });
  expect(acknowledged).toEqual(["57"]);
  expect(sounding.has(task.id)).toBe(false);
  expect(reminders.next()).toBe("2026-12-10T11:00:00");
});

test("an absolute one-off snooze never suppresses a newly recurring alarm delivered by sync", async () => {
  const { store, task, workspace, reminders, rings, check } = await reminderFixture(
    new FaultingStore(),
    false
  );
  await reminders.chooseSnooze({ taskId: task.id }, { kind: "oneHour" });
  expect(reminders.snoozes()[0]?.occurrence).toBeNull();

  const newDue = { ...due, time: "10:05:00" };
  const recurring = {
    ...task,
    due: newDue,
    recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
  };
  await workspace.applyRemote({ tasks: { put: [recurring] } });
  expect(reminders.snoozes()).toEqual([]);
  // An old Linux notification may still be visible after sync.
  await reminders.handle(task.id, "snooze", pressed, false, null);
  expect(reminders.snoozes()).toEqual([]);
  await check(pressed + 5 * 60_000);

  expect(rings[1]?.alarm).toMatchObject({
    taskId: task.id,
    at: "2026-12-10T10:05:00",
    reason: { kind: "due" },
  });
  expect((await store.load()).tasks[0]).toMatchObject({
    due: newDue,
    recurrence: recurring.recurrence,
    notes: task.notes,
  });
});
