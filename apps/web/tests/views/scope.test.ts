import { beforeAll, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { inScope, inSource, NO_SCOPE } from "@web/views/scope";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

describe("the filter bar", () => {
  test("narrows a list by project with its sub-projects, label and priority", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const work = await workspace.addProject("Work");
    const child = await workspace.addProject({ name: "Child", parentId: work.id });
    const label = await workspace.addLabel("errands", "teal");
    await workspace.addTask({ title: "Top", projectId: work.id, priority: 1 });
    await workspace.addTask({ title: "Nested", projectId: child.id, priority: 3 });
    await workspace.addTask({ title: "Loose", labels: [label.id] });
    const { tasks, projects } = workspace.getState();
    const titles = (scope: Partial<typeof NO_SCOPE>) =>
      inScope(tasks, { ...NO_SCOPE, ...scope }, projects).map((task) => task.title);

    expect(inScope(tasks, NO_SCOPE, projects)).toBe(tasks);
    expect(titles({ projectId: work.id })).toEqual(["Top", "Nested"]);
    expect(titles({ projectId: work.id, priority: 2 })).toEqual(["Top"]);
    expect(titles({ labelId: label.id })).toEqual(["Loose"]);
  });

  test("shows every project in a source and composes with a project selection", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const first = await workspace.addProject({ name: "First Calendar", account: "work" });
    const child = await workspace.addProject({ name: "Child Calendar", parentId: first.id });
    const second = await workspace.addProject({ name: "Second Calendar", account: "work" });
    const personal = await workspace.addProject({ name: "Personal Calendar", account: "personal" });
    const local = await workspace.addProject("Local Calendar");
    const inboxTask = await workspace.addTask({ title: "Inbox Task" });
    const firstTask = await workspace.addTask({ title: "First Task", projectId: first.id });
    const childTask = await workspace.addTask({ title: "Child Task", projectId: child.id });
    const secondTask = await workspace.addTask({ title: "Second Task", projectId: second.id });
    const personalTask = await workspace.addTask({
      title: "Personal Task",
      projectId: personal.id,
    });
    const localTask = await workspace.addTask({ title: "Local Task", projectId: local.id });
    const snapshot = structuredClone(workspace.snapshot());
    const { tasks, projects } = workspace.getState();
    const ids = (scope: Partial<typeof NO_SCOPE>) =>
      inScope(tasks, { ...NO_SCOPE, ...scope }, projects).map(({ id }) => id);

    expect(ids({ accountId: "work" })).toEqual([firstTask.id, childTask.id, secondTask.id]);
    expect(ids({ accountId: "personal" })).toEqual([personalTask.id]);
    expect(ids({ accountId: null })).toEqual([inboxTask.id, localTask.id]);
    expect(ids({ accountId: "work", projectId: first.id })).toEqual([firstTask.id, childTask.id]);
    expect(ids({ accountId: "work", projectId: personal.id })).toEqual([]);
    expect(inSource(tasks, "work", projects)).toEqual([firstTask, childTask, secondTask]);
    expect(inScope(tasks, NO_SCOPE, projects)).toBe(tasks);
    expect(workspace.snapshot()).toEqual(snapshot);
  });

  test("rescheduling several tasks is one step to undo", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const due = { date: "2026-12-01", time: "09:00:00" };
    const one = await workspace.addTask({ title: "One", due });
    const two = await workspace.addTask({ title: "Two", due });
    await workspace.rescheduleTasks([one.id, two.id], "2026-12-05");
    const dates = () => workspace.getState().tasks.map((task) => task.due);
    expect(dates()).toEqual([
      { date: "2026-12-05", time: "09:00:00" },
      { date: "2026-12-05", time: "09:00:00" },
    ]);
    await workspace.undo();
    expect(dates()).toEqual([due, due]);
  });
});
