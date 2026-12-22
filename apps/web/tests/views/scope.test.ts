import { beforeAll, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { inScope, NO_SCOPE } from "@web/views/scope";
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
