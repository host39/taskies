// The reminders editor: toggling, adding an offset, changing the mode, and the task panel.

import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Reminder } from "@taskies/wasm";
import { addBefore, RemindersEditor, toggled } from "@web/components/Reminders/RemindersEditor";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TaskDetail } from "@web/components/TaskDetail/TaskDetail";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";

const UI: Ui = {
  today: "2026-12-05",
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  showHelp: () => undefined,
  notify: () => undefined,
  run: async () => true,
};

beforeAll(loadTestDomain);

describe("reminders editor", () => {
  test("toggles a reminder on and off", () => {
    const on = toggled([], { kind: "atDue" });
    expect(on).toEqual([{ kind: "atDue" }]);
    expect(toggled(on, { kind: "atDue" })).toEqual([]);
  });

  test("adds a before-due offset once", () => {
    const one = addBefore([], 30);
    expect(one).toEqual([{ kind: "beforeDue", minutes: 30 }]);
    expect(addBefore(one, 30)).toEqual(one);
    expect(addBefore([], 99999)).toEqual([{ kind: "beforeDue", minutes: 43200 }]);
  });

  test("shows the reminders and the ring mode", () => {
    const reminders: Reminder[] = [{ kind: "atDue" }, { kind: "beforeDue", minutes: 120 }];
    const html = renderToString(
      <RemindersEditor reminders={reminders} mode="fiveTimes" onChange={() => undefined} />
    );
    expect(html).toContain("2 hours before due");
    expect(html).toContain('<option value="fiveTimes" selected="">Five times</option>');
  });
});

describe("task panel", () => {
  test("hints when the reminders have no date to ring on", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const none = await workspace.addTask({ title: "No reminders", reminders: [] });
    const loose = await workspace.addTask({ title: "No date", reminders: [{ kind: "atDue" }] });
    const dated = await workspace.addTask({
      title: "Dated",
      reminders: [{ kind: "atDue" }],
      due: { date: "2026-12-06", time: null },
    });
    const show = (id: string) =>
      renderToString(
        <WorkspaceContext.Provider value={workspace}>
          <UiContext.Provider value={UI}>
            <TaskDetail taskId={id} onClose={() => undefined} />
          </UiContext.Provider>
        </WorkspaceContext.Provider>
      );
    const hint = "Add a date for these reminders to ring.";
    expect(show(none.id)).toContain(">Reminders</h3>");
    expect(show(none.id)).not.toContain(hint);
    expect(show(loose.id)).toContain(hint);
    expect(show(dated.id)).not.toContain(hint);
  });
});
