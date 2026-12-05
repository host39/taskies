import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { completePending } from "@web/widgets/android";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let workspace: Workspace;

beforeEach(async () => {
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => Date.UTC(2026, 11, 4, 12),
    () => `id-${++next}`
  );
});

describe("completePending", () => {
  test("completes open tasks once and skips missing or completed ones", async () => {
    const open = await workspace.addTask({ title: "Open" });
    const done = await workspace.addTask({ title: "Done" });
    await workspace.toggleTask(done.id);
    const count = await completePending(workspace, [open.id, open.id, done.id, "gone"]);
    expect(count).toBe(1);
    expect(workspace.task(open.id)?.completedAt).not.toBeNull();
    expect(workspace.task(done.id)?.completedAt).not.toBeNull();
  });

  test("a recurring task moves to its next date and stays open", async () => {
    const task = await workspace.addTask({
      title: "Water plants",
      due: { date: "2026-12-04", time: null },
    });
    await workspace.setRecurrence(task.id, { rule: "FREQ=DAILY", fromCompletion: false });
    await completePending(workspace, [task.id]);
    const moved = workspace.task(task.id);
    expect(moved?.completedAt).toBeNull();
    expect(moved?.due?.date).toBe("2026-12-05");
  });
});
