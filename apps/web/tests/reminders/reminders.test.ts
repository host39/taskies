import { beforeAll, beforeEach, describe, expect, rstest, test } from "@rstest/core";
import { type Account, createProject, createTask, type Reminder } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { BrowserNotifier } from "@web/reminders/browser";
import { DailySummaries, SUMMARY_TITLE } from "@web/reminders/daily";
import { NativeNotifier } from "@web/reminders/native";
import {
  type Action,
  type Memory,
  type Notifier,
  Reminders,
  type Ring,
} from "@web/reminders/reminders";
import type { Sound } from "@web/reminders/siren";
import { MemoryStore } from "@web/store/memory";
import type { CaldavState } from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

class FakeNotifier implements Notifier {
  rings: Ring[] = [];
  handler: ((taskId: string, action: Action) => void) | undefined;
  async permission(): Promise<NotificationPermission> {
    return "granted";
  }
  async request(): Promise<NotificationPermission> {
    return "granted";
  }
  async show(ring: Ring): Promise<void> {
    this.rings.push(ring);
  }
  listen(handler: (taskId: string, action: Action) => void): () => void {
    this.handler = handler;
    return () => undefined;
  }
}

class FakeSound implements Sound {
  ringing = new Set<string>();
  start(key: string): void {
    this.ringing.add(key);
  }
  stop(key: string): void {
    this.ringing.delete(key);
  }
}

function memory(): Memory {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

/** Local wall-clock time on 2026-12-10. */
function at(hours: number, minutes = 0): number {
  return new Date(2026, 11, 10, hours, minutes).getTime();
}

let clock: number;
let workspace: Workspace;
let notifier: FakeNotifier;
let reminders: Reminders;
let sound: FakeSound;

beforeEach(async () => {
  clock = at(8);
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => clock,
    () => `id-${++next}`
  );
  notifier = new FakeNotifier();
  sound = new FakeSound();
  reminders = new Reminders(workspace, notifier, () => clock, memory(), sound);
});

async function check(time: number): Promise<void> {
  clock = time;
  await reminders.check();
}

describe("Reminders", () => {
  test("repeats an undated task on its fixed cadence and catches up only the latest tick", async () => {
    const task = await workspace.addTask({
      title: "Check the meter",
      reminders: [{ kind: "interval", at: "2026-12-10T08:05:00", minutes: 5 }],
    });
    await check(at(8));
    await check(at(8, 24));
    expect(notifier.rings.map(({ alarm }) => [alarm.at, alarm.reason.kind])).toEqual([
      ["2026-12-10T08:20:00", "interval"],
    ]);
    await workspace.toggleTask(task.id);
    await check(at(8, 31));
    expect(notifier.rings).toHaveLength(1);
  });

  test("a new interval tick does not restart a five-times ring that is already active", async () => {
    await workspace.addTask({
      title: "Check the incubator",
      reminders: [{ kind: "interval", at: "2026-12-10T08:05:00", minutes: 1 }],
      reminderMode: "fiveTimes",
    });
    await check(at(8));
    for (let minute = 5; minute <= 10; minute += 1) await check(at(8, minute));
    expect(notifier.rings).toHaveLength(5);
    await check(at(8, 11));
    expect(notifier.rings[5]?.alarm.at).toBe("2026-12-10T08:11:00");
  });

  test("delays an alarm during quiet hours and rings it once afterwards", async () => {
    await workspace.setQuietHours({ start: "08:15:00", end: "09:00:00" });
    const task = await workspace.addTask({
      title: "Water the herbs",
      due: { date: "2026-12-10", time: "08:30:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(8, 40));
    expect(notifier.rings).toHaveLength(0);
    expect(reminders.next()).toBe("2026-12-10T09:00:00");
    await check(at(9));
    await check(at(9, 1));
    expect(notifier.rings.map(({ task, alarm }) => [task.id, alarm.at])).toEqual([
      [task.id, "2026-12-10T09:00:00"],
    ]);
  });

  test("enabling quiet hours does not replay a reminder that already rang", async () => {
    await workspace.addTask({
      title: "Close the greenhouse",
      due: { date: "2026-12-10", time: "08:30:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(8, 33));
    await workspace.setQuietHours({ start: "08:15:00", end: "09:00:00" });
    await check(at(8, 45));
    await check(at(9));
    expect(notifier.rings).toHaveLength(1);
  });

  test("quiet hours stop a repeating sound and allow it again afterwards", async () => {
    await workspace.setQuietHours({ start: "08:35:00", end: "09:00:00" });
    const task = await workspace.addTask({
      title: "Inspect the lights",
      due: { date: "2026-12-10", time: "08:30:00" },
      reminders: [{ kind: "atDue" }],
      reminderMode: "nonstop",
    });
    await check(at(8));
    await check(at(8, 31));
    expect(sound.ringing.has(task.id)).toBe(true);
    await check(at(8, 40));
    expect(sound.ringing.has(task.id)).toBe(false);
    expect(notifier.rings).toHaveLength(1);
    await check(at(9));
    expect(sound.ringing.has(task.id)).toBe(true);
    expect(notifier.rings).toHaveLength(2);
  });

  test("rings a task at its due time, once, and nothing from before the first check", async () => {
    await workspace.addTask({
      title: "Call the bank",
      due: { date: "2026-12-10", time: "09:30:00" },
      reminders: [{ kind: "atDue" }],
    });
    await workspace.addTask({
      title: "Yesterday",
      due: { date: "2026-12-09", time: "09:30:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(9, 29));
    expect(notifier.rings).toEqual([]);
    await check(at(9, 31));
    expect(notifier.rings.map((ring) => [ring.task.title, ring.body, ring.sticky])).toEqual([
      ["Call the bank", "Due at 09:30", false],
    ]);
    await check(at(9, 40));
    expect(notifier.rings).toHaveLength(1);
  });

  test("repeats five-times rings each minute until handled", async () => {
    const task = await workspace.addTask({
      title: "Stretch",
      due: { date: "2026-12-10", time: "10:00:00" },
      reminders: [{ kind: "atDue" }],
      reminderMode: "fiveTimes",
    });
    await check(at(8));
    await check(at(10, 0));
    await check(at(10, 0) + 30_000);
    await check(at(10, 1));
    expect(notifier.rings).toHaveLength(2);
    expect(notifier.rings[0]?.sticky).toBe(true);
    await reminders.handle(task.id, "dismiss");
    await check(at(10, 5));
    expect(notifier.rings).toHaveLength(2);
  });

  test("an alarm sounds until a nonstop reminder is handled", async () => {
    const task = await workspace.addTask({
      title: "Take the pills",
      due: { date: "2026-12-10", time: "10:00:00" },
      reminders: [{ kind: "atDue" }],
      reminderMode: "nonstop",
    });
    await check(at(8));
    await check(at(10, 0));
    expect(sound.ringing.has(task.id)).toBe(true);
    await check(at(10, 30));
    expect(notifier.rings.length).toBeGreaterThan(1);
    expect(sound.ringing.has(task.id)).toBe(true);
    await reminders.handle(task.id, "snooze");
    expect(sound.ringing.size).toBe(0);
  });

  test("five-times rings five times, then the sound stops", async () => {
    const task = await workspace.addTask({
      title: "Stand up",
      due: { date: "2026-12-10", time: "10:00:00" },
      reminders: [{ kind: "atDue" }],
      reminderMode: "fiveTimes",
    });
    await check(at(8));
    for (let minute = 0; minute <= 4; minute += 1) await check(at(10, minute));
    expect(notifier.rings).toHaveLength(5);
    expect(sound.ringing.has(task.id)).toBe(true);
    await check(at(10, 5));
    expect(notifier.rings).toHaveLength(5);
    expect(sound.ringing.size).toBe(0);
  });

  test("a once reminder makes no alarm sound", async () => {
    await workspace.addTask({
      title: "Quiet",
      due: { date: "2026-12-10", time: "10:00:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(10, 0));
    expect(notifier.rings).toHaveLength(1);
    expect(sound.ringing.size).toBe(0);
  });

  test("a snooze pressed earlier counts from when it was pressed", async () => {
    const task = await workspace.addTask({ title: "Later", reminders: [{ kind: "atDue" }] });
    clock = at(12);
    await reminders.handle(task.id, "snooze", { at: at(11) });
    expect(reminders.snoozes()).toEqual([
      { taskId: task.id, until: "2026-12-10T11:15:00", occurrence: null },
    ]);
  });

  test("completes a one-off task from a notification", async () => {
    const task = await workspace.addTask({
      title: "Water plants",
      due: { date: "2026-12-10", time: null },
      reminders: [{ kind: "atDue" }],
    });
    await reminders.handle(task.id, "complete");
    expect(workspace.task(task.id)?.completedAt).not.toBeNull();
  });

  test("snoozes on this device and rings again after the snooze", async () => {
    const task = await workspace.addTask({
      title: "Reply to Sam",
      due: { date: "2026-12-10", time: "11:00:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(11, 0));
    expect(notifier.rings).toHaveLength(1);
    await reminders.handle(task.id, "snooze");
    expect(reminders.snoozes()).toEqual([
      { taskId: task.id, until: "2026-12-10T11:15:00", occurrence: null },
    ]);
    expect(reminders.next()).toBe("2026-12-10T11:15:00");
    await check(at(11, 10));
    expect(notifier.rings).toHaveLength(1);
    await check(at(11, 16));
    expect(notifier.rings.map((ring) => ring.body)).toEqual(["Due at 11:00", "Snoozed reminder"]);
    expect(reminders.snoozes()).toEqual([]);
  });

  test("rings a persisted snooze once after reopening", async () => {
    const saved = memory();
    reminders = new Reminders(workspace, notifier, () => clock, saved);
    const task = await workspace.addTask({
      title: "Set out the recycling",
      due: { date: "2026-12-10", time: "11:00:00" },
      reminders: [{ kind: "atDue" }],
    });
    await check(at(8));
    await check(at(11));
    expect(notifier.rings.map((ring) => ring.body)).toEqual(["Due at 11:00"]);
    await reminders.handle(task.id, "snooze");
    reminders.stop();

    clock = at(11, 16);
    notifier = new FakeNotifier();
    reminders = new Reminders(workspace, notifier, () => clock, saved);
    await reminders.check();
    expect(notifier.rings.map((ring) => [ring.task.id, ring.body])).toEqual([
      [task.id, "Snoozed reminder"],
    ]);
    expect(reminders.snoozes()).toEqual([]);
    await check(at(11, 17));
    expect(notifier.rings).toHaveLength(1);
  });

  test("a duplicate Complete cannot reopen a task while a linked lookup is pending", async () => {
    const task = await workspace.addTask({ title: "Call the bank" });
    let finishLookup: (handled: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      finishLookup = resolve;
    });
    workspace.track({
      complete: () => pending,
      record: () => undefined,
      written: () => undefined,
    });

    const oldUndo = workspace.getState().undo;
    const action = reminders.handle(task.id, "complete");
    await workspace.applyRemote({ tasks: { put: [{ ...task, completedAt: clock - 60_000 }] } });
    finishLookup(false);
    await action;
    expect(workspace.task(task.id)?.completedAt).toBe(clock - 60_000);
    await reminders.handle(task.id, "complete");
    expect(workspace.task(task.id)?.completedAt).toBe(clock - 60_000);
    expect(workspace.getState().undo).toBe(oldUndo);
  });

  test("opens the task from a notification", async () => {
    const opened: string[] = [];
    reminders.onOpen((id) => opened.push(id));
    const task = await workspace.addTask({ title: "Read", reminders: [{ kind: "atDue" }] });
    await reminders.handle(task.id, "open");
    expect(opened).toEqual([task.id]);
  });

  test("uses the reminder time setting for all-day tasks", async () => {
    await workspace.setReminderTime("07:00:00");
    await workspace.addTask({
      title: "Early",
      due: { date: "2026-12-11", time: null },
      reminders: [{ kind: "atDue" }],
    });
    expect(reminders.next()).toBe("2026-12-11T07:00:00");
  });
});

describe("reminder edits", () => {
  test("a task's reminders and ring mode save through the workspace", async () => {
    const task = await workspace.addTask({
      title: "Plan",
      due: { date: "2026-12-10", time: null },
    });
    await workspace.updateTask(task.id, {
      reminders: [{ kind: "beforeDue", minutes: 30 }],
      reminderMode: "nonstop",
    });
    const saved = workspace.task(task.id);
    expect(saved?.reminders).toEqual([{ kind: "beforeDue", minutes: 30 }]);
    expect(saved?.reminderMode).toBe("nonstop");
  });
});

describe("active reminders", () => {
  async function addDaily() {
    const task = await workspace.addTask({
      title: "Morning walk",
      due: { date: "2026-12-10", time: "10:00:00" },
      recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
      reminders: [{ kind: "atDue" }],
      reminderMode: "nonstop",
    });
    await check(at(8));
    return task;
  }

  test("advancing a recurring task offline silences this occurrence but keeps the next", async () => {
    const task = await addDaily();
    await check(at(10));
    expect(sound.ringing.has(task.id)).toBe(true);
    await workspace.toggleTask(task.id);
    expect(workspace.task(task.id)?.due?.date).toBe("2026-12-11");
    await check(at(10, 1));
    expect(sound.ringing.size).toBe(0);
    expect(notifier.rings).toHaveLength(1);
    await check(new Date(2026, 11, 11, 10).getTime());
    expect(notifier.rings).toHaveLength(2);
    expect(sound.ringing.has(task.id)).toBe(true);
  });

  test("a synced recurring completion cancels the saved snooze without losing tomorrow's alarm", async () => {
    const saved = memory();
    reminders = new Reminders(workspace, notifier, () => clock, saved, sound);
    const task = await addDaily();
    await check(at(10));
    await reminders.handle(task.id, "snooze");
    expect(reminders.next()).toBe("2026-12-10T10:15:00");
    reminders.stop();

    const other = await Workspace.open(new MemoryStore(), () => at(10, 5));
    await other.applyRemote({ tasks: { put: [task] } });
    await other.toggleTask(task.id);
    await workspace.applyRemote({ tasks: { put: other.getState().tasks } });
    expect(workspace.task(task.id)?.due?.date).toBe("2026-12-11");

    clock = at(10, 6);
    reminders = new Reminders(workspace, notifier, () => clock, saved, sound);
    expect(reminders.next()).toBe("2026-12-11T10:00:00");
    await check(at(10, 15));
    expect(notifier.rings).toHaveLength(1);
    expect(sound.ringing.size).toBe(0);
    await check(new Date(2026, 11, 11, 10).getTime());
    expect(notifier.rings.map(({ alarm }) => alarm.at)).toEqual([
      "2026-12-10T10:00:00",
      "2026-12-11T10:00:00",
    ]);
  });

  test("a same-day reschedule inside the snooze window rings at its new time", async () => {
    const task = await addDaily();
    await check(at(10));
    await reminders.handle(task.id, "snooze");
    await workspace.updateTask(task.id, { due: { date: "2026-12-10", time: "10:05:00" } });
    await check(at(10, 5));
    expect(notifier.rings[1]?.alarm.at).toBe("2026-12-10T10:05:00");
    expect(reminders.snoozes()).toEqual([]);
  });

  test("a synced rename leaves a pending snooze on the same occurrence", async () => {
    const task = await addDaily();
    await check(at(10));
    await reminders.handle(task.id, "snooze");
    const renamed = { ...task, title: "Walk the dog", updatedAt: clock + 1 };
    await workspace.applyRemote({ tasks: { put: [renamed] } });
    await check(at(10, 15));
    expect(notifier.rings[1]?.alarm.reason.kind).toBe("snooze");
    expect(notifier.rings[1]?.task.title).toBe(renamed.title);
  });

  test("Android receives the absolute deadline for a notification action", async () => {
    const task = await addDaily();
    const pressed = at(10, 1) + 123;
    await reminders.handle(task.id, "snooze", { at: pressed, keepDeadline: true });
    expect(reminders.snoozes()).toEqual([
      {
        taskId: task.id,
        until: "2026-12-10T10:16:00",
        occurrence: task.due,
        deadline: pressed + 15 * 60_000,
      },
    ]);
  });

  test("a synced title change keeps ringing but removing the reminder stops it", async () => {
    const task = await addDaily();
    await check(at(10));
    const renamed = { ...task, title: "Walk the dog", updatedAt: clock + 1 };
    await workspace.applyRemote({ tasks: { put: [renamed] } });
    await check(at(10, 1));
    expect(notifier.rings[1]?.task.title).toBe(renamed.title);
    await workspace.applyRemote({
      tasks: { put: [{ ...renamed, reminders: [], updatedAt: clock + 1 }] },
    });
    await check(at(10, 2));
    expect(notifier.rings).toHaveLength(2);
    expect(sound.ringing.size).toBe(0);
  });

  test("a snoozed ring repeats after pruning until the task moves", async () => {
    const task = await addDaily();
    await check(at(10));
    await reminders.handle(task.id, "snooze");
    await check(at(10, 15));
    await workspace.updateTask(task.id, { title: "Longer walk" });
    await check(at(10, 16));
    expect(notifier.rings[2]?.alarm.reason.kind).toBe("snooze");
    await workspace.toggleTask(task.id);
    await check(at(10, 17));
    expect(sound.ringing.size).toBe(0);
  });

  test("moving the all-day reminder time stops the old five-times ring", async () => {
    await workspace.addTask({
      title: "Check mail",
      due: { date: "2026-12-10", time: null },
      reminders: [{ kind: "atDue" }],
      reminderMode: "fiveTimes",
    });
    await check(at(8));
    await check(at(9));
    expect(sound.ringing.size).toBe(1);
    await workspace.setReminderTime("10:00:00");
    await check(at(9, 1));
    expect(sound.ringing.size).toBe(0);
    await check(at(10));
    expect(notifier.rings.map((ring) => ring.alarm.at)).toEqual([
      "2026-12-10T09:00:00",
      "2026-12-10T10:00:00",
    ]);
  });

  test("dismissing while a notification opens prevents a late sound", async () => {
    const task = await addDaily();
    notifier.show = async () => reminders.handle(task.id, "dismiss");
    await check(at(10));
    expect(sound.ringing.size).toBe(0);
  });

  test("stopping the timer also stops any active sounds", async () => {
    await addDaily();
    await check(at(10));
    expect(sound.ringing.size).toBe(1);
    reminders.stop();
    expect(sound.ringing.size).toBe(0);
    await check(at(10, 1));
    expect(notifier.rings).toHaveLength(1);
  });
});

describe("foreground calendar delivery", () => {
  const atDue: Reminder = { kind: "atDue" };
  const href = "/calendar/task.ics";

  function observed(present: boolean): CaldavState {
    const resource = {
      taskId: "task",
      etag: present ? '"e1"' : '"e2"',
      ics: [
        "BEGIN:VCALENDAR",
        "BEGIN:VTODO",
        "UID:task",
        "DUE:20261210T100000",
        ...(present
          ? [
              "BEGIN:VALARM",
              "ACTION:DISPLAY",
              "TRIGGER;RELATED=END:PT0S",
              "DESCRIPTION:Reminder",
              "END:VALARM",
            ]
          : []),
        "END:VTODO",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    };
    return {
      calendars: [
        {
          projectId: "work",
          name: "Work",
          state: { href: "/calendar/", items: { [href]: resource } },
          identities: {
            version: 1,
            bindings: [{ href, id: resource.taskId, uid: resource.taskId }],
          },
          alarms: present
            ? [{ href, taskId: resource.taskId, etag: resource.etag, reminders: [atDue] }]
            : [],
        },
      ],
    };
  }

  async function setup(
    present = true,
    privateReminders: Reminder[] = [],
    initial: unknown = observed(present)
  ) {
    const source: Account = {
      id: "calendar",
      kind: "caldav",
      name: "Office",
      url: "https://dav.example.org",
      username: "sam",
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      state: initial,
    };
    const project = { ...createProject({ name: "Work", order: 1 }, "work", 1), account: source.id };
    const task = createTask(
      {
        projectId: project.id,
        title: "Call Alex",
        notes: "",
        order: 1,
        due: { date: "2026-12-10", time: "10:00:00" },
        start: { date: "2026-12-10", time: "10:00:00" },
        reminders: privateReminders,
        reminderMode: "nonstop",
      },
      "task",
      clock
    );
    const store = new MemoryStore();
    await store.write(
      { projects: { put: [project] }, tasks: { put: [task] } },
      { accounts: { put: [source] }, secrets: { put: [{ id: source.id, secret: "fixture" }] } }
    );
    workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, {
      caldav: {
        run: async () => ({
          state: observed(present),
          remote: {},
          meta: [],
          done: [],
          warnings: [],
        }),
      },
    });
    reminders = new Reminders(workspace, notifier, () => clock, memory(), sound, sync);
    notifier.request = async () => {
      throw new Error("Background delivery must not prompt");
    };
    return async (next: boolean) => {
      present = next;
      await sync.run(source.id, true);
      expect(sync.getState().status[source.id]?.status).toBe("synced");
    };
  }

  test("native permission and account-only changes update active delivery without replay", async () => {
    const refresh = await setup(false);
    const native = new NativeNotifier();
    notifier.permission = () => native.permission();
    reminders.start();
    try {
      expect(reminders.next()).toBeNull();
      await refresh(true);
      expect(reminders.next()).toBe("2026-12-10T10:00:00");
      await check(at(10));
      expect(sound.ringing.has("task")).toBe(true);
      await refresh(true);
      await check(at(10));
      expect(notifier.rings).toHaveLength(1);
      await refresh(false);
      expect(sound.ringing.size).toBe(0);
      await refresh(true);
      await check(at(10, 1));
      expect(notifier.rings).toHaveLength(1);
      expect(workspace.task("task")?.reminders ?? []).toEqual([]);
    } finally {
      reminders.stop();
    }
  });

  test("granted browser delivery uses the native notification API without asking", async () => {
    await setup();
    const seen: string[] = [];
    rstest.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor(title: string) {
          seen.push(title);
        }
      }
    );
    try {
      const browser = new BrowserNotifier();
      notifier.permission = () => browser.permission();
      notifier.show = (ring) => browser.show(ring);
      await check(at(8));
      await check(at(10));
      expect(seen).toEqual(["Call Alex"]);
      expect(sound.ringing.has("task")).toBe(true);
    } finally {
      rstest.unstubAllGlobals();
    }
  });

  test("a browser that forbids constructing notifications can still deliver reminders and summaries", async () => {
    await setup();
    await workspace.setDailySummaryTime("10:00:00");
    const seen: Array<[string, NotificationOptions]> = [];
    const worker = Object.assign(new EventTarget(), {
      getRegistration: async () => ({
        active: {},
        showNotification: async (title: string, options: NotificationOptions) => {
          seen.push([title, options]);
        },
      }),
    });
    rstest.stubGlobal("navigator", { serviceWorker: worker });
    rstest.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor() {
          throw new TypeError("This browser requires a service worker");
        }
      }
    );
    const browser = new BrowserNotifier();
    const opened: string[] = [];
    const stop = browser.listen((id) => opened.push(id));
    try {
      notifier.permission = () => browser.permission();
      notifier.show = (ring) => browser.show(ring);
      await check(at(8));
      await check(at(10));
      const daily = new DailySummaries(
        workspace,
        new MemoryStore(),
        (body) => browser.showSummary(body),
        () => clock
      );
      await daily.check();
      expect(seen).toMatchObject([
        ["Call Alex", { tag: "taskies-task", data: { kind: "taskies-reminder", taskId: "task" } }],
        [SUMMARY_TITLE, { body: "Today: Call Alex", data: { kind: "taskies-summary" } }],
      ]);
      expect(browser.deliveryUnavailable()).toBe(false);
      worker.dispatchEvent(
        new MessageEvent("message", { data: { type: "reminder-click", search: "?task=task" } })
      );
      expect(opened).toEqual(["task"]);
    } finally {
      stop();
      rstest.unstubAllGlobals();
    }
  });

  test("reports notification unavailability until a delivery succeeds", async () => {
    let active = false;
    rstest.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: async () =>
          active ? { active: {}, showNotification: async () => {} } : undefined,
      },
    });
    rstest.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor() {
          throw new TypeError("This browser requires a service worker");
        }
      }
    );
    const browser = new BrowserNotifier();
    const states: boolean[] = [];
    const stop = browser.subscribeDelivery(() => states.push(browser.deliveryUnavailable()));
    try {
      await expect(browser.showSummary("Today: Call Alex")).rejects.toThrow("service worker");
      active = true;
      await expect(browser.showSummary("Today: Call Alex")).resolves.toBe(true);
      expect(states).toEqual([true, false]);
    } finally {
      stop();
      rstest.unstubAllGlobals();
    }
  });

  test("stopping while permission is pending prevents a late notification", async () => {
    await setup();
    await check(at(8));
    let grant: () => void = () => {
      throw new Error("Permission was never checked");
    };
    notifier.permission = () =>
      new Promise((resolve) => {
        grant = () => resolve("granted");
      });
    const pending = check(at(10));
    reminders.stop();
    grant();
    await pending;
    expect(notifier.rings).toEqual([]);
    expect(sound.ringing.size).toBe(0);
  });

  for (const permission of ["denied", "default"] as const) {
    test(`browser permission ${permission} skips calendar delivery without replay after grant`, async () => {
      await setup();
      notifier.permission = async () => permission;
      await check(at(8));
      await check(at(10));
      notifier.permission = async () => "granted";
      await check(at(10, 1));
      expect(notifier.rings).toHaveLength(0);
      expect(sound.ringing.size).toBe(0);
    });
  }

  test("unavailable browser notifications do not replace a private alarm in the same interval", async () => {
    await setup(true, [{ kind: "beforeDue", minutes: 15 }]);
    const browser = new BrowserNotifier();
    notifier.permission = () => browser.permission();
    await check(at(8));
    await check(at(10));
    expect(notifier.rings.map((r) => r.alarm.at)).toEqual(["2026-12-10T09:45:00"]);
  });

  test("a remote removal during the awaited repeat silences the old occurrence", async () => {
    const refresh = await setup();
    await check(at(8));
    await check(at(10));
    expect(sound.ringing.has("task")).toBe(true);
    notifier.show = async () => {
      await refresh(false);
    };
    await check(at(10, 1));
    expect(sound.ringing.size).toBe(0);
    expect(reminders.next()).toBeNull();
  });

  test("revocation while showing a calendar notification prevents late audio", async () => {
    await setup();
    await check(at(8));
    notifier.show = async () => {
      notifier.permission = async () => "denied";
    };
    await check(at(10));
    expect(sound.ringing.size).toBe(0);
  });

  for (const initial of [false, true]) {
    test(`an equal-time calendar trigger changing from ${initial} preserves the private start repeat`, async () => {
      const refresh = await setup(initial, [{ kind: "atStart" }]);
      reminders.start();
      try {
        await check(at(10));
        expect(notifier.rings.map((ring) => ring.alarm.reason.kind)).toEqual(["start"]);
        await refresh(!initial);
        expect(sound.ringing.has("task")).toBe(true);
        await check(at(10) + 30_000);
        expect(notifier.rings).toHaveLength(1);
        await check(at(10, 1));
        expect(notifier.rings.map((ring) => ring.alarm.reason.kind)).toEqual(["start", "start"]);
      } finally {
        reminders.stop();
      }
    });
  }

  test("malformed calendar cache entries cannot interrupt private notification delivery", async () => {
    const [calendar] = observed(true).calendars;
    const known = calendar.alarms?.[0];
    const alarms = [
      null,
      { ...known, reminders: "atDue" },
      { ...known, reminders: new Array<Reminder>(1) },
      {
        ...known,
        reminders: [
          null,
          { kind: "overdue" },
          { kind: "absolute" },
          { kind: "beforeDue", minutes: 0 },
          { kind: "beforeDue", minutes: 0.5 },
          { kind: "beforeDue", minutes: "1" },
          { kind: "beforeDue", minutes: 43201 },
        ],
      },
    ];
    await setup(true, [{ kind: "beforeDue", minutes: 15 }], {
      calendars: [{ ...calendar, alarms }],
    });
    await check(at(8));
    await check(at(10));
    expect(notifier.rings.map((ring) => ring.alarm.at)).toEqual(["2026-12-10T09:45:00"]);
    expect(notifier.rings[0].task.reminders).toEqual([{ kind: "beforeDue", minutes: 15 }]);
  });

  test("a same-valued private edit continues exactly one ring after calendar removal", async () => {
    const refresh = await setup();
    await check(at(8));
    await check(at(10));
    await workspace.updateTask("task", { reminders: [atDue] });
    await refresh(false);
    await check(at(10, 1));
    expect(notifier.rings).toHaveLength(2);
    expect(workspace.task("task")?.reminders).toEqual([atDue]);
    expect(sound.ringing.has("task")).toBe(true);
  });
});
