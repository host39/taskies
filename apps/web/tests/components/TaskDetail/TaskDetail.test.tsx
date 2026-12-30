import { beforeAll, expect, rs, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TaskDetail } from "@web/components/TaskDetail/TaskDetail";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";

const ui: Ui = {
  deleteRecords: () => undefined,
  today: "2026-12-05",
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  openSearch: () => undefined,
  showHelp: () => undefined,
  notify: () => undefined,
  run: async () => true,
};

beforeAll(loadTestDomain);

test("shows Open in Habits only for a task with an eligible link URL", async () => {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const task = await workspace.addTask({ title: "Water plants" });
  const sync = await Sync.open(workspace, store, {});
  const show = () =>
    renderToString(
      <WorkspaceContext.Provider value={workspace}>
        <SyncContext.Provider value={sync}>
          <UiContext.Provider value={ui}>
            <TaskDetail taskId={task.id} onClose={() => undefined} />
          </UiContext.Provider>
        </SyncContext.Provider>
      </WorkspaceContext.Provider>
    );

  expect(show()).not.toContain("Open in Habits");

  const url = "https://habits.example.com/habits/water%2Fplants";
  const link = rs.spyOn(sync.links, "url").mockReturnValue(url);
  const html = show();
  expect(link).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }));
  expect(html).toContain(`href="${url}" target="_blank" rel="noreferrer"`);
  expect(html).toContain("Open in Habits");
  link.mockRestore();
});
