// One run consumes both setup tokens. Use fresh, disposable API databases with password sign-in
// and every Taskies link setting enabled in Milestones. No web server is needed.
import { afterEach, expect, rstest, test } from "@rstest/core";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { isStep, register, signIn, wipe } from "@web/sync/auth";
import { Sync } from "@web/sync/engine";
import { TaskiesAdapter } from "@web/sync/taskies";
import { addDays, localDate } from "@web/views/dates";
import { Workspace } from "@web/workspace/workspace";
import { z } from "zod";

const TASKIES = "http://127.0.0.1:3000";
const MILESTONES = "http://127.0.0.1:3002";
const record = z.object({ data: z.object({ id: z.string(), revision: z.string() }).loose() });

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

/** Reads and writes as the independent Milestones client, outside the link session. */
function planner(token: string) {
  async function call(path: string, method = "GET", data?: unknown, revision?: string) {
    const response = await fetch(`${MILESTONES}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(revision && { "if-match": `"${revision}"` }),
      },
      body: JSON.stringify(data),
    });
    if (!response.ok)
      throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 ? undefined : ((await response.json()) as unknown);
  }
  const read = async (path: string) => record.parse(await call(path)).data;
  return {
    call,
    read,
    async add(path: string, data: object, parent?: string) {
      const revision = parent && (await read(parent)).revision;
      return record.parse(await call(path, "POST", data, revision)).data;
    },
    async edit(path: string, data: object) {
      await call(path, "PATCH", data, (await read(path)).revision);
    },
    async remove(path: string) {
      await call(path, "DELETE", undefined, (await read(path)).revision);
    },
  };
}

test.runIf(process.env.LINKS_TEST_DISPOSABLE === "1")(
  "a Taskies device keeps linked tasks in step with an independent Milestones API",
  async () => {
    const taskiesSetup = process.env.LINKS_TEST_TASKIES_SETUP_TOKEN;
    const milestonesSetup = process.env.LINKS_TEST_MILESTONES_SETUP_TOKEN;
    if (!taskiesSetup || !milestonesSetup)
      throw new Error("Both disposable setup tokens are required.");
    await Promise.all([loadTestCrypto(), loadTestDomain()]);

    const tasks = await setup(TASKIES, taskiesSetup, "planner");
    const plans = await setup(MILESTONES, milestonesSetup, "strategist");
    const plan = planner(plans.token);
    const project = await plan.add("/projects", { title: "Lisbon" });
    const items = `/projects/${project.id}/tasks`;
    const add = (data: object) => plan.add(items, data, `/projects/${project.id}`);
    const train = await add({ title: "Book train", description: "Window seat", priority: "high" });
    const trainPath = `${items}/${train.id}`;
    const seat = await plan.add(`${trainPath}/subtasks`, { title: "Pick a seat" }, trainPath);

    let clock = new Date().setHours(12, 0, 0, 0);
    const now = () => clock++;
    const day = localDate(new Date(clock));
    const store = new MemoryStore();
    const workspace = await Workspace.open(store, now);
    const sync = await Sync.open(workspace, store, { taskies: new TaskiesAdapter() }, { now });
    const { id } = await sync.addAccount(
      { kind: "taskies", name: "Tasks", url: TASKIES, order: 0 },
      tasks.token
    );
    await workspace.setHomeAccount(id);
    const trip = await workspace.addProject({ name: "Trip", account: id });
    const { links } = sync;
    const local = (taskId: string) => {
      const task = workspace.task(taskId);
      if (!task) throw new Error("The Taskies task is gone.");
      return task;
    };

    await links.connect(id, "milestones", MILESTONES, await session(MILESTONES, plans));
    expect(await links.previewMilestones(id)).toMatchObject({
      projects: 1,
      tasks: 2,
      createsTasks: true,
      selectable: expect.arrayContaining([
        { id: train.id, title: "Lisbon / Book train" },
        { id: seat.id, title: "Lisbon / Book train / Pick a seat" },
      ]),
    });

    // Milestones to Taskies: a leaf task and a subtask become Taskies tasks.
    const hotel = await add({ title: "Book hotel", description: "Near the river" });
    const hotelPath = `${items}/${hotel.id}`;
    await links.pairMilestones(id, { projectId: trip.id, remoteId: hotel.id });
    const [task] = workspace.snapshot().tasks;
    expect(task).toMatchObject({
      title: "Book hotel",
      projectId: trip.id,
      links: [{ app: "milestones", server: MILESTONES, id: hotel.id }],
    });
    expect(await plan.call(`${hotelPath}/links`)).toMatchObject({
      items: [{ app: "taskies", server: TASKIES, id: task.id }],
    });
    expect(links.milestonesUrl(local(task.id))).toBe(`${MILESTONES}/#/tasks/${hotel.id}`);
    await links.pairMilestones(id, { projectId: trip.id, remoteId: seat.id });

    // Title, notes, dates and priority travel both ways once agreed.
    await links.syncMilestonesTitle(id, { localId: task.id });
    await links.syncMilestonesNotes(id, { source: "milestones", localId: task.id });
    expect(local(task.id).notes).toBe("Near the river");
    await workspace.updateTask(task.id, {
      priority: 2,
      start: { date: day, time: null },
      due: { date: addDays(day, 3), time: null },
    });
    await sync.runAll(true);
    await links.syncMilestonesPlanning(id, "schedule", { source: "taskies", localId: task.id });
    await links.syncMilestonesPlanning(id, "priority", { source: "taskies", localId: task.id });
    expect(await plan.read(hotelPath)).toMatchObject({
      start: day,
      end: addDays(day, 3),
      priority: "high",
    });
    await plan.edit(hotelPath, {
      title: "Book a hotel",
      description: "With breakfast",
      end: addDays(day, 5),
      priority: "urgent",
    });
    await sync.runAll(true);
    expect(local(task.id)).toMatchObject({
      title: "Book a hotel",
      notes: "With breakfast",
      due: { date: addDays(day, 5) },
      priority: 1,
    });
    await workspace.updateTask(task.id, { title: "Book the hotel", notes: "Late arrival" });
    await sync.runAll(true);
    expect(await plan.read(hotelPath)).toMatchObject({
      title: "Book the hotel",
      description: "Late arrival",
    });

    // Completion and reopening travel both ways.
    await workspace.toggleTask(task.id);
    await sync.runAll(true);
    expect(await plan.read(hotelPath)).toMatchObject({ status: "done" });
    await plan.edit(hotelPath, { status: "todo" });
    await sync.runAll(true);
    expect(local(task.id).completedAt).toBeNull();

    // Recorded time arrives as an imported copy.
    const endedAt = now();
    const span = { taskId: task.id, startedAt: endedAt - 1_800_000, endedAt, note: "Calls" };
    await workspace.addEntry(span);
    await links.syncMilestonesTime(id, task.id);
    const reference = { server: TASKIES, id: task.id };
    expect(await plan.call(`${hotelPath}/links/taskies-time`, "POST", reference)).toMatchObject({
      entries: [{ note: "Calls" }],
    });

    // Taskies to Milestones: a selected task is created in the chosen project.
    const visa = await workspace.addTask({ projectId: trip.id, title: "Check visa" });
    await sync.runAll(true);
    await links.pairMilestones(id, { localId: visa.id, remoteProjectId: project.id });
    const created = links.milestonesView(id, visa.id)?.remoteId;
    expect(await plan.read(`${items}/${created}`)).toMatchObject({ title: "Check visa" });

    // A recurring task keeps its dates in Taskies and sends a summary.
    await workspace.updateTask(visa.id, { due: { date: day, time: null } });
    await workspace.setRecurrence(visa.id, { rule: "FREQ=DAILY", fromCompletion: false });
    await sync.runAll(true);
    await workspace.toggleTask(visa.id);
    expect(local(visa.id)).toMatchObject({ completedAt: null, due: { date: addDays(day, 1) } });
    expect(await plan.call(`${items}/${created}/links`)).toMatchObject({
      taskiesRecurrence: [{ total: 1, nextOccurrence: addDays(day, 1) }],
    });
    await workspace.undo();
    expect(local(visa.id).due?.date).toBe(day);

    // Paired projects and labels.
    await links.pairMilestonesProject(id, {
      localProjectId: trip.id,
      remoteProjectId: project.id,
    });
    expect((await links.previewMilestonesProject(id)).selectable).toHaveLength(4);
    await links.setMilestonesProjectAdmission(id, task.id, true);
    const urgent = await workspace.addLabel("Travel");
    await workspace.updateTask(task.id, { labels: [urgent.id] });
    const remoteLabel = await plan.add("/labels", {
      projectId: project.id,
      name: "Travel",
      color: [10, 20, 30],
    });
    await links.editMilestonesLabel(id, task.id, urgent.id, remoteLabel.id, "pair");
    await links.editMilestonesLabel(id, task.id, urgent.id, remoteLabel.id, "add");
    expect(await links.milestonesLabelChoices(id, task.id)).toMatchObject({
      taskies: [{ id: urgent.id, linkedId: remoteLabel.id }],
      milestones: [{ id: remoteLabel.id, linkedId: urgent.id, assigned: true }],
    });
    await links.removeMilestonesProject(id);

    // Reviewed deletions travel both ways.
    await links.reviewMilestonesDeletion(id, task.id);
    await plan.remove(hotelPath);
    await sync.runAll(true);
    expect(workspace.task(task.id)).toBeUndefined();
    const pack = await workspace.addTask({ projectId: trip.id, title: "Pack" });
    await sync.runAll(true);
    await links.pairMilestones(id, { localId: pack.id, remoteProjectId: project.id });
    const packed = links.milestonesView(id, pack.id)?.remoteId;
    await links.reviewMilestonesDeletion(id, pack.id);
    await workspace.deleteTask(pack.id);
    await sync.runAll(true);
    await expect(plan.read(`${items}/${packed}`)).rejects.toThrow("404");

    // Unlinking keeps both tasks and removes the references.
    await links.refreshMilestones(id, { remove: true, localId: visa.id });
    await sync.runAll(true);
    expect(local(visa.id).links ?? []).toEqual([]);
    expect(await plan.call(`${items}/${created}/links`)).toMatchObject({ items: [] });
  },
  90_000
);
