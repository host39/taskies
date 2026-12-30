// The reminders editor: toggling, adding an offset, changing the mode, and the task panel.

import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Reminder } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import {
  addBefore,
  ReminderList,
  RemindersEditor,
  ringText,
  toggled,
} from "@web/components/Reminders/RemindersEditor";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TaskDetail } from "@web/components/TaskDetail/TaskDetail";
import { MemoryStore } from "@web/store/memory";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";

const UI: Ui = {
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

  test("says when a reminder rings, or which date it still needs", () => {
    const today = "2026-12-05";
    expect(ringText({ kind: "atDue" }, "2026-12-05T17:00:00", today)).toBe("Today 17:00");
    expect(ringText({ kind: "overdue" }, "2026-12-06T09:00:00", today)).toBe(
      "Daily from Tomorrow 09:00"
    );
    expect(ringText({ kind: "atStart" }, null, today)).toBe("Needs a start date");
    expect(ringText({ kind: "beforeDue", minutes: 60 }, null, today)).toBe("Needs a due date");
  });

  test("keeps fixed times and separate cadences distinct in the task editor", async () => {
    const first = { kind: "atDateTime", at: "2026-12-05T13:00:00" } as const;
    const second = { kind: "atDateTime", at: "2026-12-06T15:00:00" } as const;
    const hourly = { kind: "interval", at: first.at, minutes: 60 } as const;
    const daily = { kind: "interval", at: first.at, minutes: 1440 } as const;
    const reminders = [first, second, hourly, daily];
    expect(toggled([first], second)).toEqual([first, second]);
    expect(toggled([first, hourly], daily)).toEqual([first, hourly, daily]);
    expect(toggled(reminders, hourly)).toEqual([first, second, daily]);
    const workspace = await Workspace.open(new MemoryStore());
    const task = await workspace.addTask({ title: "No due date", reminders });
    expect(task.due).toBeNull();
    expect(task.reminders).toEqual(reminders);
    const render = (dates?: { start: null; due: null }) =>
      renderToString(
        <WorkspaceContext.Provider value={workspace}>
          <UiContext.Provider value={UI}>
            <ReminderList
              reminders={dates ? (task.reminders ?? []) : []}
              dates={dates}
              onChange={() => undefined}
            />
          </UiContext.Provider>
        </WorkspaceContext.Provider>
      );
    const editor = render({ start: null, due: null });
    expect(editor).toContain("Add Date and Time");
    expect(editor).toContain('aria-label="Edit Reminder for Sat 5 Dec 2026 13:00"');
    expect(editor).toContain('aria-label="Remove Reminder for Sun 6 Dec 2026 15:00"');
    expect(editor).toContain(
      'aria-label="Edit Reminder for Every 1 hour from Sat 5 Dec 2026 13:00"'
    );
    expect(editor).toContain(
      'aria-label="Remove Reminder for Every 1 day from Sat 5 Dec 2026 13:00"'
    );
    expect(render()).not.toContain("Add Date and Time");
  });

  test("shows the reminders, when each rings, and the ring mode", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const reminders: Reminder[] = [{ kind: "atDue" }, { kind: "beforeDue", minutes: 120 }];
    const html = renderToString(
      <WorkspaceContext.Provider value={workspace}>
        <UiContext.Provider value={UI}>
          <RemindersEditor
            reminders={reminders}
            mode="fiveTimes"
            dates={{ start: null, due: { date: "2026-12-05", time: "17:00:00" } }}
            onChange={() => undefined}
          />
        </UiContext.Provider>
      </WorkspaceContext.Provider>
    );
    expect(html).toContain("2 hours before due");
    expect(html).toContain("Today 17:00");
    expect(html).toContain("Today 15:00");
    expect(html).toContain('<option value="fiveTimes" selected="">Five times</option>');
  });
});

describe("task panel", () => {
  test("says which date a reminder still needs to ring", async () => {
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
    const hint = "Needs a due date";
    expect(show(none.id)).toContain(">No reminders<");
    expect(show(none.id)).not.toContain(hint);
    expect(show(loose.id)).toContain(hint);
    expect(show(dated.id)).not.toContain(hint);
  });
});
