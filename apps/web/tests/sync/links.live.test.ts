// One run consumes both setup tokens. Use fresh, disposable API databases with
// password sign-in and the Taskies link enabled in Habits. No web server is needed.
import { createHash } from "node:crypto";
import { afterEach, expect, rstest, test } from "@rstest/core";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { isStep, register, setupStatus, signIn, wipe } from "@web/sync/auth";
import { Sync } from "@web/sync/engine";
import { TaskiesAdapter } from "@web/sync/taskies";
import { addDays, localDate } from "@web/views/dates";
import { Workspace } from "@web/workspace/workspace";

const TASKIES = "http://127.0.0.1:3000";
const HABITS = "http://127.0.0.1:3001";
const WALK = "/api/v1/habits/walk";
const EVENTS = `${WALK}/completions`;

afterEach(() => {
  rstest.unstubAllGlobals();
});

async function setup(server: string, setupToken: string, username: string) {
  const password = crypto.randomUUID();
  const signed = await register(server, { username, displayName: username, password, setupToken });
  wipe(signed);
  return { username, password, token: signed.outcome.token };
}

async function session(server: string, account: { username: string; password: string }) {
  const signed = await signIn(server, account);
  wipe(signed);
  if (isStep(signed.outcome)) throw new Error("Unexpected second step.");
  return signed.outcome.token;
}

async function device(token: string, now: () => number) {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store, now);
  const sync = await Sync.open(workspace, store, { taskies: new TaskiesAdapter() }, { now });
  const { id } = await sync.addAccount(
    { kind: "taskies", name: "Tasks", url: TASKIES, order: 0 },
    token
  );
  expect(sync.getState().status[id].status).toBe("synced");
  return { workspace, sync, id };
}

function occurrence(day: string, slot: number) {
  const key = JSON.stringify(["walk", day, slot]);
  return `occurrence-${createHash("sha256").update(key).digest("hex")}`;
}

test.runIf(process.env.LINKS_TEST_DISPOSABLE === "1")(
  "two Taskies devices share a recurring task and Habits history across independent APIs",
  async () => {
    const taskiesSetup = process.env.LINKS_TEST_TASKIES_SETUP_TOKEN;
    const habitsSetup = process.env.LINKS_TEST_HABITS_SETUP_TOKEN;
    if (!taskiesSetup || !habitsSetup)
      throw new Error("Both disposable setup tokens are required.");
    await Promise.all([loadTestCrypto(), loadTestDomain()]);

    let contacts = 0;
    const request = fetch;
    rstest.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const { origin } = new URL(url);
      if (origin === HABITS) contacts++;
      else if (origin !== TASKIES) throw new Error("Unexpected destination.");
      return request(url, {
        ...init,
        redirect: "error",
        signal: init?.signal ?? AbortSignal.timeout(10_000),
      });
    });
    for (const server of [TASKIES, HABITS]) {
      expect((await setupStatus(server)).needsSetup).toBe(true);
    }
    const tasks = await setup(TASKIES, taskiesSetup, "planner");
    const habits = await setup(HABITS, habitsSetup, "walker");

    // Read and write as the independent Habits client, outside the link session.
    async function habitsApi(path: string, method = "GET", data?: unknown): Promise<unknown> {
      const response = await fetch(HABITS + path, {
        method,
        headers: { authorization: `Bearer ${habits.token}`, "content-type": "application/json" },
        body: JSON.stringify(data),
      });
      expect(response.ok).toBe(true);
      return response.status === 204 ? undefined : response.json();
    }

    let clock = new Date().setHours(12, 0, 0, 0);
    const now = () => clock++;
    const day = localDate(new Date(clock));
    const schedule = {
      starts: day,
      cadence: "daily",
      days: [],
      target: 1,
      perDay: 2,
      rule: "FREQ=DAILY",
    };
    const habit = {
      id: "walk",
      name: "Walk",
      group: "Health",
      reminder: "08:00",
      archived: false,
      schedules: [schedule],
    };
    await habitsApi("/api/v1/habits", "POST", habit);

    const before = contacts;
    const { workspace, sync, id } = await device(tasks.token, now);
    const project = await workspace.addProject({ name: "Outdoors", account: id });
    await sync.runAll(true);
    expect(contacts).toBe(before);
    await sync.links.connect(id, "habits", HABITS, await session(HABITS, habits));
    expect(sync.links.view(id)?.habits).toMatchObject([{ id: "walk", name: "Walk" }]);
    await sync.links.select(id, "walk", project.id);
    const [task] = workspace.snapshot().tasks;
    expect(task).toMatchObject({
      title: "Walk",
      projectId: project.id,
      completedAt: null,
      due: { date: day },
      recurrence: { rule: schedule.rule },
      links: [{ app: "habits", server: HABITS, id: "walk" }],
    });
    const linked = { ...habit, links: [{ app: "taskies", server: TASKIES, id: task.id }] };
    expect(await habitsApi(WALK)).toEqual({ data: linked });
    await workspace.updateTask(task.id, { notes: "Take water" });
    await sync.runAll(true);

    const other = await device(await session(TASKIES, tasks), now);
    expect(other.workspace.task(task.id)?.notes).toBe("Take water");
    await other.sync.links.connect(other.id, "habits", HABITS, await session(HABITS, habits));
    expect(other.sync.links.view(other.id)?.habits).toMatchObject([{ taskId: task.id }]);

    // Both devices complete slot one before either syncs. Only one event counts.
    await workspace.toggleTask(task.id);
    await other.workspace.toggleTask(task.id);
    await sync.runAll(true);
    await other.sync.runAll(true);
    expect(other.sync.links.view(other.id)?.status).toBe("synced");
    expect(await habitsApi(EVENTS)).toMatchObject({
      total: 1,
      items: [{ id: occurrence(day, 1), habitId: "walk", day }],
    });
    expect(other.workspace.task(task.id)?.due?.date).toBe(day);

    await sync.links.pause(id, true);
    const second = {
      id: occurrence(day, 2),
      habitId: "walk",
      day,
      recordedAt: new Date(now()).toISOString(),
    };
    await habitsApi(EVENTS, "POST", second);
    const alternate = { ...schedule, cadence: "alternate", rule: "FREQ=DAILY;INTERVAL=2" };
    const edited = { ...linked, name: "Hike", schedules: [alternate] };
    await habitsApi(WALK, "PUT", edited);
    const paused = contacts;
    await sync.runAll(true);
    expect(contacts).toBe(paused);
    expect(workspace.task(task.id)?.due?.date).toBe(day);
    await sync.links.pause(id, false);
    await sync.runAll(true);
    expect(workspace.snapshot().tasks).toMatchObject([
      {
        id: task.id,
        title: "Hike",
        notes: "Take water",
        completedAt: null,
        due: { date: addDays(day, 2) },
        recurrence: { rule: alternate.rule },
      },
    ]);

    await habitsApi(`${EVENTS}/${second.id}`, "DELETE");
    await sync.runAll(true);
    expect(workspace.task(task.id)?.due?.date).toBe(day);
    await workspace.toggleTask(task.id);
    await sync.runAll(true);
    expect(workspace.task(task.id)?.due?.date).toBe(addDays(day, 2));
    const history = await habitsApi(EVENTS);
    expect(history).toMatchObject({ total: 2 });

    await sync.links.unlink(id, "walk");
    await sync.runAll(true);
    await other.sync.runAll(true);
    for (const client of [workspace, other.workspace]) {
      expect(client.snapshot().tasks).toMatchObject([
        { id: task.id, title: "Hike", notes: "Take water" },
      ]);
      expect(client.task(task.id)?.links ?? []).toEqual([]);
    }
    expect(await habitsApi(WALK)).toEqual({ data: { ...edited, links: [] } });
    expect(await habitsApi(EVENTS)).toEqual(history);
  },
  90_000
);
