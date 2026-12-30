import type { ListRole } from "@web/sync/shares";
// A new task saves with its name, priority and subtasks, and nothing is written before Add Task.
// The phone task sheet: an open task shows every field in its row; a blocked parent offers Complete all.

import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { type Draft, readDraft, saveDraft } from "@web/components/TaskEditor/draft";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";
import { taskActions } from "@web/components/TaskSheet/fields";
import { TaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { MemoryStore } from "@web/store/memory";
import { addDays, localDate } from "@web/views/dates";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

const today = localDate(new Date());

const UI: Ui = {
  deleteRecords: () => undefined,
  today,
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

type Completion = Parameters<typeof taskActions>[0]["completion"];
type TaskEdits = Parameters<typeof taskActions>[0]["edits"];

const ACTIONS = { onCancel: () => undefined, onSaved: () => undefined };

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
  return readDraft(
    draft,
    {},
    { projects, sections, labels, global: workspace.settings().defaults },
    today,
    "09:00:00"
  );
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

  test("uses reminder defaults in Quick Add and keeps explicit choices in the editor", async () => {
    const store = new MemoryStore();
    const workspace = await Workspace.open(store);
    const existing = await workspace.addTask({ title: "Existing task" });
    await workspace.setDefaults({ reminders: [{ kind: "atDue" }], reminderMode: "fiveTimes" });

    const draft = { text: "Call tomorrow", ignored: [], typed: {} };
    const quickAdd = read(workspace, draft);
    expect(quickAdd.fields.reminders).toEqual([{ kind: "atDue" }]);
    const added = await saveDraft(workspace, quickAdd);

    const reminder = { kind: "beforeDue", minutes: 30 } as const;
    const picked = await saveDraft(
      workspace,
      read(workspace, {
        ...draft,
        typed: { reminders: [reminder], reminderMode: "once" },
      })
    );
    const cleared = await saveDraft(
      workspace,
      read(workspace, { ...draft, typed: { reminders: [] } })
    );

    const { tasks } = await store.load();
    expect(tasks.find((task) => task.id === added.id)).toMatchObject({
      reminders: [{ kind: "atDue" }],
      reminderMode: "fiveTimes",
    });
    const explicit = tasks.find((task) => task.id === picked.id);
    expect(explicit?.reminders).toEqual([reminder]);
    expect(explicit?.reminderMode ?? "once").toBe("once");
    expect(tasks.find((task) => task.id === cleared.id)?.reminders ?? []).toEqual([]);
    expect(tasks.find((task) => task.id === existing.id)).toEqual(existing);
  });

  test("shows its pills and writes nothing until Add Task", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const html = render(workspace, <TaskEditor defaults={{}} {...ACTIONS} />);
    expect(html).toContain('aria-label="Task name"');
    expect(html).toContain('placeholder="Description"');
    expect(html).toContain("More");
    expect(html).toContain('aria-label="Project: Inbox"');
    expect(html).toContain("Add Task");
    // Files need a saved task.
    expect(html).not.toContain("Add Attachment");
    expect(workspace.getState().tasks).toHaveLength(0);
  });

  test("starts with the view's defaults", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const project = await workspace.addProject("Widgets");
    const defaults = { projectId: project.id, date: today, priority: 2 } as const;
    const html = render(workspace, <TaskEditor defaults={defaults} {...ACTIONS} />);
    expect(html).toContain('aria-label="Project: Widgets"');
    expect(html).toContain("Today");
    expect(html).toContain("Priority 2");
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
    expect(html).toContain('data-subtasks="true"');
    expect(html).toContain("Fill the can");
    expect(html).toContain("Widgets");
    expect(html).toContain("errands");
    expect(html).toContain("Plan.pdf");
    expect(html).toMatch(/aria-label="High priority" name="[^"]*" checked=""/);
    expect(html).toContain("When due");
    expect(html).toMatch(/Start<\/span>.*?None/);
    expect(html).toContain("Start Timer");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("0m");
    expect(html).not.toContain("Log Time");
    expect(html).toContain("Complete</button>");
    // Ask AI shows only with a helper set up.
    expect(html).not.toContain("Ask AI");
  });

  test("its menu offers what fits the task", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const due = { date: today, time: null };
    const once = await workspace.addTask({ title: "Once", due });
    const weekly = await workspace.addTask({
      title: "Weekly",
      due,
      recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
    });
    const called: string[] = [];
    const deletion: { onDeleted?: () => void } = {};
    const edits = {
      completeForever: async () => called.push("forever"),
      remove: (onDeleted?: () => void) => {
        deletion.onDeleted = onDeleted;
        called.push("review deletion");
      },
    } as unknown as TaskEdits;
    const menu = (task: Task, blocked: number, onAsk?: () => void, role?: ListRole) =>
      taskActions({
        task,
        role,
        edits,
        completion: { blocked, completeAll: () => called.push("all") } as unknown as Completion,
        onClose: () => called.push("close"),
        onAsk,
      });
    const labels = (items: ReturnType<typeof menu>) => items.map((item) => item.label);
    expect(labels(menu(once, 0))).toEqual(["Delete Task"]);
    expect(labels(menu(once, 0, undefined, "editor"))).toEqual(["Delete Task"]);
    expect(labels(menu(weekly, 2, undefined, "viewer"))).toEqual([]);
    expect(labels(menu(weekly, 2, () => undefined))).toEqual([
      "Ask AI",
      "Complete All",
      "Complete Forever",
      "Delete Task",
    ]);
    menu(weekly, 0).at(-1)?.onSelect();
    expect(called).toEqual(["review deletion"]);
    deletion.onDeleted?.();
    expect(called).toEqual(["review deletion", "close"]);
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
