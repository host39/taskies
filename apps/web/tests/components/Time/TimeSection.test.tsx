import { beforeAll, expect, test } from "@rstest/core";
import type { Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TimeSection } from "@web/components/Time/TimeSection";
import { MemoryStore } from "@web/store/memory";
import { localDate } from "@web/views/dates";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";

const ui: Ui = {
  deleteRecords: () => undefined,
  today: localDate(new Date()),
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  openSearch: () => undefined,
  showHelp: () => undefined,
  notify: () => undefined,
  run: async (action) => {
    await action();
    return true;
  },
};

beforeAll(loadTestDomain);

function render(workspace: Workspace, task: Task) {
  return renderToString(
    <WorkspaceContext.Provider value={workspace}>
      <UiContext.Provider value={ui}>
        <TimeSection task={task} />
      </UiContext.Provider>
    </WorkspaceContext.Provider>
  );
}

test("shows tracked and estimated time with overage while details remain collapsed", async () => {
  const workspace = await Workspace.open(new MemoryStore());
  const task = await workspace.addTask({ title: "Planning" });
  await workspace.updateTask(task.id, { estimateMinutes: 10 });
  await workspace.addEntry({
    taskId: task.id,
    startedAt: Date.now() - 30 * 60_000,
    minutes: 12,
    note: "Draft",
  });

  const html = render(workspace, workspace.getState().tasks[0]);
  expect(html).toContain("12m<!-- --> of 10m");
  expect(html).toContain('data-over="true"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Start Timer");
  expect(html).not.toContain("Draft");
});

test("shows Pause or Resume and Stop without opening details", async () => {
  const workspace = await Workspace.open(new MemoryStore());
  const task = await workspace.addTask({ title: "Planning" });
  await workspace.startTimer(task.id);

  let html = render(workspace, task);
  expect(html).toContain('aria-label="Pause Timer"');
  expect(html).toContain('aria-label="Stop Timer"');
  expect(html).toContain("Running for");

  await workspace.pauseTimer(workspace.getState().timeEntries[0].id);
  html = render(workspace, task);
  expect(html).toContain('aria-label="Resume Timer"');
  expect(html).toContain('aria-label="Stop Timer"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Paused at");
});
