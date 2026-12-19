// The phone task sheet: a new task saves with its name, priority and subtasks; nothing is written
// before Save; an open task shows every field in its row; a blocked parent offers Complete all.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { type Draft, readDraft, saveDraft } from "@web/components/TaskEditor/draft";
import { NewTaskSheet, TaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { addDays, localDate } from "@web/views/dates";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

const today = localDate(new Date());

const UI: Ui = {
  today,
  openTask: () => undefined,
  quickAdd: () => undefined,
  editFilter: () => undefined,
  showHelp: () => undefined,
  notify: () => undefined,
  run: async (action) => {
    await action();
    return true;
  },
};

beforeAll(loadTestDomain);

function render(workspace: Workspace, node: ReactNode): string {
  return renderToString(
    <WorkspaceContext.Provider value={workspace}>
      <UiContext.Provider value={UI}>{node}</UiContext.Provider>
    </WorkspaceContext.Provider>
  );
}

/** Reads a draft against the workspace, as the sheet does on every change. */
function read(workspace: Workspace, draft: Draft) {
  const { projects, sections, labels } = workspace.getState();
  return readDraft(draft, {}, { projects, sections, labels, global: {} }, today, "09:00:00");
}

describe("new task", () => {
  test("saves with its name, the picked priority and the typed subtasks", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const reading = read(workspace, { text: "Buy milk", ignored: [], typed: { priority: 1 } });
    expect(reading.title).toBe("Buy milk");
    expect(reading.fields.priority).toBe(1);

    const task = await saveDraft(workspace, reading, ["Check the fridge", "Find a bag"]);
    const { tasks } = workspace.getState();
    expect(task.title).toBe("Buy milk");
    expect(task.priority).toBe(1);
    expect(
      tasks
        .filter((item) => item.parentId === task.id)
        .map((item) => item.title)
        .sort()
    ).toEqual(["Check the fridge", "Find a bag"]);

    await workspace.undo();
    expect(workspace.getState().tasks).toHaveLength(0);
  });

  test("reads quick-add syntax in the name, and a picked field wins over it", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const typed = read(workspace, { text: "Call mom tomorrow p2", ignored: [], typed: {} });
    expect(typed.title).toBe("Call mom");
    expect(typed.fields.priority).toBe(2);
    expect(typed.fields.due?.date).toBe(addDays(today, 1));

    const picked = read(workspace, {
      text: "Call mom tomorrow p2",
      ignored: [],
      typed: { priority: 3 },
    });
    const task = await saveDraft(workspace, picked);
    expect(task.title).toBe("Call mom");
    expect(task.priority).toBe(3);
  });

  test("shows every row and writes nothing until Save, so Close discards the draft", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const before = workspace.getState().tasks.length;
    const html = render(workspace, <NewTaskSheet defaults={{}} onClose={() => undefined} />);
    expect(html).toContain("Create Task");
    expect(html).toContain('aria-label="Close new task"');
    expect(html).toContain('placeholder="Task name"');
    expect(html).toContain("No date");
    expect(html).toContain('placeholder="Description"');
    expect(html).toContain("Does not repeat");
    expect(html).toContain('placeholder="Add Subtask"');
    expect(html).toContain("Inbox");
    expect(html).toContain("Add Tags");
    expect(html).toMatch(/aria-label="No priority" name="[^"]*" checked=""/);
    expect(html).toContain("No reminders");
    expect(html).toContain("No start date");
    // Files need a saved task.
    expect(html).not.toContain("Add Attachment");
    expect(workspace.getState().tasks.length).toBe(before);
  });

  test("starts with the view's defaults", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const project = await workspace.addProject("Widgets");
    const html = render(
      workspace,
      <NewTaskSheet
        defaults={{ projectId: project.id, date: today, priority: 2 }}
        onClose={() => undefined}
      />
    );
    expect(html).toContain("Widgets");
    expect(html).toContain("Today");
    expect(html).toMatch(/aria-label="Medium priority" name="[^"]*" checked=""/);
  });
});

describe("open task", () => {
  test("shows its fields, subtasks, files, time and actions", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const project = await workspace.addProject("Widgets");
    const label = await workspace.addLabel("errands", "teal");
    const task = await workspace.addTask({
      title: "Water plants",
      notes: "The ones on the balcony",
      projectId: project.id,
      priority: 1,
      labels: [label.id],
      due: { date: today, time: "09:00:00" },
      recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
      reminders: [{ kind: "atDue" }],
    });
    await workspace.addTask({ title: "Fill the can", parentId: task.id });
    await workspace.addAttachment(task.id, {
      name: "Plan.pdf",
      type: "application/pdf",
      bytes: new TextEncoder().encode("%PDF").buffer,
    });

    const html = render(workspace, <TaskSheet taskId={task.id} onClose={() => undefined} />);
    expect(html).toContain("Water plants");
    expect(html).toContain('data-priority="1"');
    expect(html).toContain("Today 09:00");
    expect(html).toContain("The ones on the balcony");
    expect(html).toContain("Every week");
    expect(html).toContain('data-repeating="true"');
    expect(html).toContain("Complete this occurrence and schedule the next");
    expect(html).toContain("Fill the can");
    expect(html).toContain("Widgets");
    expect(html).toContain("errands");
    expect(html).toContain("Plan.pdf");
    expect(html).toMatch(/aria-label="High priority" name="[^"]*" checked=""/);
    expect(html).toContain("When due");
    expect(html).toContain("No start date");
    expect(html).toContain('aria-label="Start Timer"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("0m");
    expect(html).not.toContain("Log Time");
    expect(html).toContain("Complete Forever");
    expect(html).toContain("Delete Task");
    // The checkbox at the top completes the task; Ask AI shows only with a helper set up.
    expect(html).not.toContain(">Complete<");
    expect(html).not.toContain("Ask AI");
  });

  test("a parent held back by open subtasks gets a softer checkbox and Complete all", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const task = await workspace.addTask({ title: "Trip" });
    await workspace.addTask({ title: "Pack", parentId: task.id });

    const html = render(workspace, <TaskSheet taskId={task.id} onClose={() => undefined} />);
    expect(html).toContain('data-blocked="true"');
    expect(html).toContain("1 open subtask: finish it first, or use Complete All");
    expect(html).toContain("Complete All");

    await workspace.completeAll(task.id);
    const after = render(workspace, <TaskSheet taskId={task.id} onClose={() => undefined} />);
    expect(after).not.toContain('data-blocked="true"');
    expect(after).not.toContain("Complete All");
  });
});
