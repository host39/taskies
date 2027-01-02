import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { addDays, localDate } from "@web/views/dates";
import { INBOX, listData, Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

class FlakyStore extends MemoryStore {
  fail = false;
  override async write(...args: Parameters<MemoryStore["write"]>) {
    if (this.fail) {
      throw new Error("disk full");
    }
    return super.write(...args);
  }
}

let store: FlakyStore;
let clock: number;
let workspace: Workspace;

beforeEach(async () => {
  store = new FlakyStore();
  clock = 100;
  let next = 0;
  workspace = await Workspace.open(
    store,
    () => clock++,
    () => `id-${++next}`
  );
});

describe("Workspace", () => {
  test.each(["task", "section", "project"] as const)(
    "reviews the exact attachments and tracked time removed with a %s",
    async (kind) => {
      const project = await workspace.addProject("Trip");
      const section = await workspace.addSection(project.id, "Travel");
      const parent = await workspace.addTask({
        title: "Parent",
        projectId: project.id,
        sectionId: section.id,
      });
      const child = await workspace.addTask({ title: "Child", parentId: parent.id });
      const unrelated = await workspace.addTask({ title: "Keep me" });
      clock = 600_000;
      const timer = await workspace.addEntry({ taskId: child.id, startedAt: 0, minutes: 5 });
      const file = (name: string) => ({
        name,
        type: "text/plain",
        bytes: new TextEncoder().encode(name).buffer,
      });
      const original = await workspace.addAttachment(child.id, file("original.txt"));
      const target = {
        kind,
        id: { task: parent.id, section: section.id, project: project.id }[kind],
      };
      const reviewed = workspace.planDeletion(target);
      expect(reviewed.change).toMatchObject({
        tasks: { delete: [parent.id, child.id] },
        timeEntries: { delete: [timer.id] },
        attachments: { delete: [original.id] },
      });

      await workspace.deleteAttachment(original.id);
      const replacement = await workspace.addAttachment(child.id, file("replacement.txt"));
      const before = await store.load();
      const revised = await workspace.deletePlan(reviewed);
      expect(revised?.change.attachments?.delete).toEqual([replacement.id]);
      expect(await store.load()).toEqual(before);
      if (!revised) throw new Error("Expected a revised deletion plan");

      await workspace.deletePlan(revised);
      expect((await store.load()).tasks).toEqual([unrelated]);
      expect((await store.load()).attachments).toEqual([]);
      expect((await store.load()).timeEntries).toEqual([]);
      await workspace.undo();
      const restored = await store.load();
      expect(restored.tasks).toHaveLength(before.tasks.length);
      expect(restored.tasks).toEqual(expect.arrayContaining(before.tasks));
      expect(restored.attachments).toEqual(before.attachments);
      expect(restored.timeEntries).toEqual(before.timeEntries);
      expect(await (await workspace.blob(replacement.id))?.text()).toBe("replacement.txt");
    }
  );

  test("creates the Inbox once", async () => {
    expect(workspace.inbox().id).toBe(INBOX);
    const again = await Workspace.open(store);
    expect(again.getState().projects).toHaveLength(1);
  });

  test("adds tasks to the Inbox in order and persists them", async () => {
    await workspace.addTask({ title: "First" });
    await workspace.addTask({ title: "Second" });
    const stored = (await store.load()).tasks;
    expect(stored.map((task) => [task.title, task.projectId, task.order])).toEqual([
      ["First", INBOX, 0],
      ["Second", INBOX, 1],
    ]);
  });

  test("undo takes back a completion", async () => {
    const task = await workspace.addTask({ title: "Pay rent" });
    await workspace.toggleTask(task.id);
    expect(workspace.getState().undo?.label).toBe("Task completed");
    expect(workspace.task(task.id)?.completedAt).not.toBeNull();

    await workspace.undo();
    expect(workspace.task(task.id)?.completedAt).toBeNull();
    expect((await store.load()).tasks[0]?.completedAt).toBeNull();
  });

  test("undo reverses completion while keeping a description updated by sync", async () => {
    const task = await workspace.addTask({ title: "Pay rent" });
    await workspace.toggleTask(task.id);
    const completed = workspace.task(task.id);
    if (!completed) throw new Error("Missing completed task");
    const { revision } = await store.readSync();
    await workspace.applySync(
      { tasks: { put: [{ ...completed, notes: "Ask for Kim", updatedAt: clock + 50 }] } },
      {},
      revision
    );

    await workspace.undo();
    expect((await store.load()).tasks[0]).toMatchObject({
      completedAt: null,
      notes: "Ask for Kim",
    });
  });

  test("undo refuses when sync replaced the same field", async () => {
    const task = await workspace.addTask({ title: "Original" });
    const edited = await workspace.updateTask(task.id, { title: "Local edit" });
    const incoming = { ...edited, title: "Newer synced edit", updatedAt: clock + 50 };
    await workspace.applyRemote({ tasks: { put: [incoming] } });

    await expect(workspace.undo()).rejects.toThrow("one of its records changed elsewhere");
    expect(workspace.getState().undo).toBeNull();
    expect((await store.load()).tasks).toEqual([incoming]);
  });

  test("deleting a project deletes its tasks, and undo restores both", async () => {
    const project = await workspace.addProject("Work");
    await workspace.addTask({ title: "Report", projectId: project.id });
    await workspace.deleteProject(project.id);
    expect(workspace.getState().tasks).toHaveLength(0);

    await workspace.undo();
    expect(workspace.project(project.id)?.name).toBe("Work");
    expect(workspace.getState().tasks.map((task) => task.title)).toEqual(["Report"]);
  });

  test("the Inbox cannot be deleted", async () => {
    await expect(workspace.deleteProject(INBOX)).rejects.toThrow("The Inbox cannot be deleted");
  });

  test("a failed write leaves memory unchanged and reports the error", async () => {
    const task = await workspace.addTask({ title: "Keep" });
    store.fail = true;
    await expect(workspace.updateTask(task.id, { title: "Lost" })).rejects.toThrow("disk full");
    expect(workspace.task(task.id)?.title).toBe("Keep");
    expect(workspace.getState().error).toBe("Could not save: disk full");
  });

  test("domain validation errors reach the caller and change nothing", async () => {
    await expect(workspace.addTask({ title: "   " })).rejects.toThrow("title: must not be empty");
    expect(workspace.getState().tasks).toHaveLength(0);
  });
});

describe("List copies and reviewed merges", () => {
  function list(id: string) {
    const data = listData(workspace.getState(), id);
    if (!data) throw new Error(`The test list ${id} is missing.`);
    return data;
  }

  test("copies a list into its own IDs, then merges newer and missing tasks", async () => {
    const source = await workspace.addProject({ name: "Original", account: "account" });
    const section = await workspace.addSection(source.id, "Doing");
    const task = await workspace.addTask({
      title: "Original task",
      projectId: source.id,
      sectionId: section.id,
    });
    const copied = await workspace.importListCopy(list(source.id), "account");
    const old = list(copied.id).tasks[0];
    expect(copied.id).not.toBe(source.id);
    expect(copied.sourceId).toBe(source.id);
    expect(old?.id).not.toBe(task.id);
    expect(old?.sourceId).toBe(task.id);
    expect(old?.sectionId).toBe(list(copied.id).sections[0]?.id);

    await workspace.updateTask(task.id, { title: "Newer task" });
    await workspace.addTask({ title: "Missing task", projectId: source.id });
    await workspace.mergeReviewedLists(list(source.id), list(copied.id), "account");

    expect(
      list(copied.id)
        .tasks.map(({ title }) => title)
        .sort()
    ).toEqual(["Missing task", "Newer task"]);
    expect(list(copied.id).tasks.find(({ id }) => id === old?.id)?.title).toBe("Newer task");
    expect(list(source.id).tasks).toHaveLength(2);
  });

  test("copies a shared list only after reviewing its current content", async () => {
    const source = await workspace.addProject({ name: "Shared list", account: "account" });
    const task = await workspace.addTask({ title: "Original task", projectId: source.id });
    const reviewed = list(source.id);
    await workspace.updateTask(task.id, { title: "Edited task" });

    await expect(workspace.copyReviewedList(reviewed, "account")).rejects.toThrow(
      "The shared list changed."
    );
    expect(workspace.getState().projects.map(({ id }) => id)).toEqual([INBOX, source.id]);

    const copy = await workspace.copyReviewedList(list(source.id), "account");
    expect(copy.id).not.toBe(source.id);
    expect(copy.account).toBe("account");
    expect(copy.sourceId).toBe(source.id);
    expect(list(copy.id).tasks[0]).toMatchObject({ title: "Edited task", sourceId: task.id });
    expect(list(copy.id).tasks[0]?.id).not.toBe(task.id);
    expect(list(source.id).tasks[0]?.id).toBe(task.id);
  });

  test("rejects a merge when a reviewed destination changes", async () => {
    const source = await workspace.addProject({ name: "Original", account: "account" });
    await workspace.addTask({ title: "Original task", projectId: source.id });
    const copied = await workspace.importListCopy(list(source.id), "account");
    const reviewed = list(copied.id);
    await workspace.addTask({ title: "Local edit", projectId: copied.id });

    await expect(
      workspace.mergeReviewedLists(list(source.id), reviewed, "account")
    ).rejects.toThrow("One of the lists changed.");
    expect(list(copied.id).tasks.map(({ title }) => title)).toEqual([
      "Original task",
      "Local edit",
    ]);
  });
});

describe("Workspace with sections, labels and subtasks", () => {
  test("a subtask joins its parent's project and section", async () => {
    const project = await workspace.addProject("Work");
    const section = await workspace.addSection(project.id, "Doing");
    const parent = await workspace.addTask({
      title: "Launch",
      projectId: project.id,
      sectionId: section.id,
    });
    const child = await workspace.addTask({ title: "Write notes", parentId: parent.id });
    expect([child.projectId, child.sectionId, child.parentId]).toEqual([
      project.id,
      section.id,
      parent.id,
    ]);
  });

  test("a parent completes only after its subtasks, and reopening a subtask reopens it", async () => {
    const parent = await workspace.addTask({ title: "Trip" });
    const child = await workspace.addTask({ title: "Pack", parentId: parent.id });
    await expect(workspace.toggleTask(parent.id)).rejects.toThrow('finish it first: "Pack"');
    expect(workspace.task(parent.id)?.completedAt).toBeNull();
    await workspace.toggleTask(child.id);
    await workspace.toggleTask(parent.id);
    expect(workspace.task(parent.id)?.completedAt).not.toBeNull();
    await workspace.toggleTask(child.id);
    expect(workspace.task(parent.id)?.completedAt).toBeNull();
    expect(workspace.task(child.id)?.completedAt).toBeNull();
  });

  test("complete all finishes a blocked parent with its subtasks in one undo step", async () => {
    const parent = await workspace.addTask({ title: "Trip" });
    const child = await workspace.addTask({ title: "Pack", parentId: parent.id });
    await workspace.completeAll(parent.id);
    expect(workspace.task(parent.id)?.completedAt).not.toBeNull();
    expect(workspace.task(child.id)?.completedAt).not.toBeNull();
    expect(workspace.getState().undo?.label).toBe("2 tasks completed");
    await workspace.undo();
    expect(workspace.task(parent.id)?.completedAt).toBeNull();
    expect(workspace.task(child.id)?.completedAt).toBeNull();
  });

  test("moving a parent to another project takes its subtasks along", async () => {
    const project = await workspace.addProject("Home");
    const parent = await workspace.addTask({ title: "Clean" });
    const child = await workspace.addTask({ title: "Kitchen", parentId: parent.id });
    await workspace.moveTask(parent.id, { projectId: project.id });
    expect(workspace.task(child.id)?.projectId).toBe(project.id);
    expect((await store.load()).tasks.every((task) => task.projectId === project.id)).toBe(true);
  });

  test("deleting a task deletes its subtasks; undo brings them back", async () => {
    const parent = await workspace.addTask({ title: "Plan" });
    await workspace.addTask({ title: "Step", parentId: parent.id });
    await workspace.deleteTask(parent.id);
    expect(workspace.getState().tasks).toHaveLength(0);
    await workspace.undo();
    expect(workspace.getState().tasks).toHaveLength(2);
  });

  test("deleting a label removes it from tasks", async () => {
    const label = await workspace.addLabel("errands");
    const task = await workspace.addTask({ title: "Post office", labels: [label.id] });
    await workspace.deleteLabel(label.id);
    expect(workspace.task(task.id)?.labels).toEqual([]);
    await expect(workspace.addLabel("errands")).resolves.toBeDefined();
    await expect(workspace.addLabel("Errands")).rejects.toThrow("already exists");
  });

  test("recolouring a label checks the colour and can be undone", async () => {
    const label = await workspace.addLabel("home", "red");
    await workspace.recolorLabel(label.id, "blue");
    expect(workspace.label(label.id)?.color).toBe("blue");
    await expect(workspace.recolorLabel(label.id, "#ff0000")).rejects.toThrow();
    await workspace.undo();
    expect(workspace.label(label.id)?.color).toBe("red");
  });

  test("deleting a project removes its sub-projects, sections and tasks", async () => {
    const parent = await workspace.addProject("Parent");
    const child = await workspace.addProject({ name: "Child", parentId: parent.id });
    await workspace.addSection(child.id, "Later");
    await workspace.addTask({ title: "Deep", projectId: child.id });
    await workspace.deleteProject(parent.id);
    const state = workspace.getState();
    expect([state.projects.length, state.sections.length, state.tasks.length]).toEqual([1, 0, 0]);
  });

  test("a project cannot move inside its own sub-project", async () => {
    const parent = await workspace.addProject("Parent");
    const child = await workspace.addProject({ name: "Child", parentId: parent.id });
    await expect(workspace.updateProject(parent.id, { parentId: child.id })).rejects.toThrow(
      "cannot be inside"
    );
  });
});

describe("Workspace saved filters", () => {
  test("saves a filter, rejects a broken query, and deletes it with its view options", async () => {
    const filter = await workspace.addFilter({ name: "Urgent", query: "p1 & (today | overdue)" });
    await workspace.setViewOptions(`filter:${filter.id}`, {
      sort: [{ key: "due" }],
      group: "priority",
      showCompleted: false,
      flat: false,
      compact: false,
      layout: "list",
      board: { columns: "section", collapsed: [] },
    });
    expect(workspace.viewOptions(`filter:${filter.id}`)?.group).toBe("priority");
    await expect(workspace.addFilter({ name: "Bad", query: "p1 &" })).rejects.toThrow("query");

    await workspace.deleteFilter(filter.id);
    expect(workspace.getState().filters).toHaveLength(0);
    expect(workspace.viewOptions(`filter:${filter.id}`)).toBeUndefined();
    const stored = await store.load();
    expect([stored.filters.length, stored.views.length]).toEqual([0, 0]);
  });
});

describe("Workspace recurring tasks", () => {
  const weekly = { rule: "FREQ=WEEKLY;BYDAY=MO,TH", fromCompletion: false };

  test("completing a recurring task moves it to its next date and keeps it open", async () => {
    const task = await workspace.addTask({
      title: "Water plants",
      due: { date: "2026-12-03", time: null },
      recurrence: weekly,
    });
    expect(workspace.task(task.id)?.recurrence).toEqual(weekly);
    await workspace.toggleTask(task.id);
    const after = workspace.task(task.id);
    expect(after?.completedAt).toBeNull();
    expect(after?.due?.date).toBe("2026-12-07");
    expect(workspace.getState().undo?.label).toMatch(/^Rescheduled to Mon 7 Dec/);
    expect(workspace.getState().tasks).toHaveLength(1);

    await workspace.undo();
    expect(workspace.task(task.id)?.due?.date).toBe("2026-12-03");
  });

  test("setting a repeat on a task without a due date makes it due today", async () => {
    const task = await workspace.addTask({ title: "Stretch" });
    const after = await workspace.setRecurrence(task.id, {
      rule: "FREQ=DAILY",
      fromCompletion: false,
    });
    expect(after.due?.date).toBe(localDate(new Date(clock - 1)));
    expect(workspace.getState().undo?.label).toBe("Repeat set");

    await workspace.setRecurrence(task.id, null);
    expect(workspace.task(task.id)?.recurrence ?? null).toBeNull();
    expect(workspace.task(task.id)?.due).not.toBeNull();
  });

  test("complete forever completes the task and stops the repeat", async () => {
    const task = await workspace.addTask({
      title: "Haircut",
      due: { date: "2026-12-04", time: null },
      recurrence: { rule: "FREQ=WEEKLY;INTERVAL=4", fromCompletion: true },
    });
    await workspace.completeForever(task.id);
    const after = workspace.task(task.id);
    expect(after?.completedAt).not.toBeNull();
    expect(after?.recurrence ?? null).toBeNull();
    expect(after?.due?.date).toBe("2026-12-04");
  });
});

describe("Workspace calendar", () => {
  test("rescheduling a task moves its due date, keeps the time, and undoes", async () => {
    const task = await workspace.addTask({
      title: "Call the bank",
      due: { date: "2026-12-04", time: "09:30:00" },
    });
    await workspace.rescheduleTask(task.id, "2026-12-09");
    expect(workspace.task(task.id)?.due).toEqual({ date: "2026-12-09", time: "09:30:00" });
    expect(workspace.getState().undo?.label).toMatch(/^Rescheduled to Wed 9 Dec/);

    await workspace.undo();
    expect(workspace.task(task.id)?.due?.date).toBe("2026-12-04");
  });
});

describe("Workspace task defaults", () => {
  const today = () => localDate(new Date(clock));

  test("new tasks start from the global defaults; changing them leaves old tasks alone", async () => {
    const before = await workspace.addTask({ title: "Before" });
    expect(before.due).toBeNull();
    await workspace.setDefaults({
      due: { kind: "tomorrow" },
      dueTime: { kind: "at", time: "09:00:00" },
      priority: 2,
    });
    const day = addDays(today(), 1);
    const task = await workspace.addTask({ title: "After" });
    expect(task.due).toEqual({ date: day, time: "09:00:00" });
    expect(task.priority).toBe(2);
    expect(workspace.task(before.id)?.due).toBeNull();
    expect((await store.load()).settings[0]?.defaults.priority).toBe(2);

    await workspace.resetDefaults();
    expect((await workspace.addTask({ title: "Reset" })).due).toBeNull();
  });

  test("project defaults override the global ones, and typed values override both", async () => {
    await workspace.setDefaults({ priority: 3, due: { kind: "today" } });
    const project = await workspace.addProject("Work");
    const office = await workspace.addLabel("office");
    await workspace.setProjectDefaults(project.id, {
      priority: 1,
      labels: [office.id],
      due: { kind: "none" },
    });
    const task = await workspace.addTask(
      { title: "Report" },
      { context: { projectId: project.id } }
    );
    expect(task.projectId).toBe(project.id);
    expect(task.priority).toBe(1);
    expect(task.labels).toEqual([office.id]);
    expect(task.due).toBeNull();

    const typed = await workspace.addTask(
      { title: "Urgent", priority: 4, due: { date: "2026-12-24", time: null } },
      { context: { projectId: project.id } }
    );
    expect(typed.priority).toBe(4);
    expect(typed.due).toEqual({ date: "2026-12-24", time: null });

    await workspace.setProjectDefaults(project.id, null);
    expect(workspace.project(project.id)?.defaults ?? null).toBeNull();
  });

  test("applying synced task rows preserves their reminders and notes", async () => {
    const source = await Workspace.open(new MemoryStore());
    const due = { date: "2026-12-24", time: "09:00:00" };
    const without = await source.addTask({ title: "Without a reminder", notes: "Keep me", due });
    const withReminder = await source.addTask({
      title: "With a reminder",
      due,
      reminders: [{ kind: "beforeDue", minutes: 15 }],
    });
    await workspace.setDefaults({ reminders: [{ kind: "atDue" }], reminderMode: "nonstop" });

    await workspace.applyRemote({ tasks: { put: [without, withReminder] } });

    expect((await store.load()).tasks).toEqual([without, withReminder]);
  });

  test("context and quick-add syntax fill in what was not typed", async () => {
    const errands = await workspace.addLabel("errands");
    const task = await workspace.addTask(
      { title: "Buy stamps" },
      {
        context: { date: "2026-12-09", labels: [errands.id] },
        parsed: { priority: 1, due: { date: "2026-12-10", time: "17:00:00" } },
      }
    );
    expect(task.due).toEqual({ date: "2026-12-10", time: "17:00:00" });
    expect(task.priority).toBe(1);
    expect(task.labels).toEqual([errands.id]);
  });

  test("new labels from the title are created in the same undo step", async () => {
    const existing = await workspace.addLabel("Bills");
    const task = await workspace.addTask(
      { title: "Pay rent" },
      { newLabels: ["home", "bills", "Home"] }
    );
    const labels = workspace.getState().labels;
    const home = labels.find((label) => label.name === "home");
    expect(labels).toHaveLength(2);
    expect(task.labels).toEqual([home?.id, existing.id]);

    await workspace.undo();
    expect(workspace.getState().labels.map((label) => label.name)).toEqual(["Bills"]);
    expect(workspace.task(task.id)).toBeUndefined();
  });

  test("a default repeat gives the task a due date", async () => {
    await workspace.setDefaults({
      recurrence: { kind: "every", recurrence: { rule: "FREQ=DAILY", fromCompletion: false } },
    });
    const task = await workspace.addTask({ title: "Journal" });
    expect(task.recurrence?.rule).toBe("FREQ=DAILY");
    expect(task.due?.date).toBe(today());
    const plain = await workspace.addTask({ title: "Once", recurrence: null });
    expect(plain.recurrence ?? null).toBeNull();
  });

  test("subtasks stay with their parent whatever the defaults say", async () => {
    const project = await workspace.addProject("Garden");
    await workspace.setDefaults({ projectId: project.id });
    const parent = await workspace.addTask({ title: "Plan" }, { context: { projectId: INBOX } });
    const child = await workspace.addTask({ title: "Seeds", parentId: parent.id });
    expect(parent.projectId).toBe(INBOX);
    expect(child.projectId).toBe(INBOX);
    expect(child.parentId).toBe(parent.id);
  });

  test("invalid defaults are rejected and nothing is saved", async () => {
    await expect(workspace.setDefaults({ priority: 9 })).rejects.toThrow("priority");
    expect(workspace.settings().defaults).toEqual({});
  });
});

describe("boards", () => {
  test("moving a card saves the domain's change and undoes as one step", async () => {
    const project = await workspace.addProject("Work");
    const section = await workspace.addSection(project.id, "Doing");
    const parent = await workspace.addTask({ title: "Ship", projectId: project.id });
    const child = await workspace.addTask({ title: "Test", parentId: parent.id });
    await workspace.moveCard(
      "section",
      { id: parent.id, from: "none", to: section.id, order: 5 },
      { today: "2026-12-04", sections: [section] }
    );
    expect(workspace.getState().undo?.label).toBe("Task moved");
    expect(workspace.task(parent.id)?.sectionId).toBe(section.id);
    expect(workspace.task(parent.id)?.order).toBe(5);
    expect(workspace.task(child.id)?.sectionId).toBe(section.id);
    await workspace.undo();
    expect(workspace.task(parent.id)?.sectionId).toBeNull();
    expect(workspace.task(child.id)?.sectionId).toBeNull();
  });

  test("a column the task cannot take is refused and nothing changes", async () => {
    const task = await workspace.addTask({ title: "Ship" });
    await expect(
      workspace.moveCard("priority", { id: task.id, from: "p4", to: "p9" }, { today: "2026-12-04" })
    ).rejects.toThrow("priority");
    expect(workspace.task(task.id)?.priority).toBe(4);
  });

  test("a task added in a priority or no-date column takes its value", async () => {
    await workspace.setDefaults({ due: { kind: "today" } });
    const urgent = await workspace.addTask(
      { title: "Urgent" },
      { context: { priority: 1, undated: true } }
    );
    expect(urgent.priority).toBe(1);
    expect(urgent.due).toBeNull();
  });
});

describe("time tracking", () => {
  const MINUTE = 60_000;

  test("a timer starts, pauses, resumes and stops, saved as it goes", async () => {
    const task = await workspace.addTask({ title: "Write report" });
    clock = 1_000_000;
    await workspace.startTimer(task.id);
    const [timer] = workspace.timers();
    expect(timer?.taskId).toBe(task.id);
    expect(workspace.getState().undo?.label).toBe("Timer started");
    // A running timer is stored, so it survives a reload.
    expect((await store.load()).timeEntries).toEqual([timer]);

    clock = 1_000_000 + 10 * MINUTE;
    await workspace.pauseTimer(timer?.id ?? "");
    clock = 1_000_000 + 25 * MINUTE;
    await workspace.resumeTimer(timer?.id ?? "");
    clock = 1_000_000 + 40 * MINUTE;
    await workspace.stopTimer(timer?.id ?? "");
    const stopped = workspace.entry(timer?.id ?? "");
    expect(stopped?.endedAt).not.toBeNull();
    expect(stopped?.pausedMs).toBeGreaterThanOrEqual(15 * MINUTE);
    expect(workspace.timers()).toEqual([]);
  });

  test("starting a timer stops the running one, unless parallel timers are on", async () => {
    const first = await workspace.addTask({ title: "First" });
    const second = await workspace.addTask({ title: "Second" });
    await workspace.startTimer(first.id);
    await workspace.startTimer(second.id);
    expect(workspace.timers().map((entry) => entry.taskId)).toEqual([second.id]);
    // One undo step takes back the start and the stop together.
    await workspace.undo();
    expect(workspace.timers().map((entry) => entry.taskId)).toEqual([first.id]);

    await workspace.setParallelTimers(true);
    expect(workspace.parallelTimers()).toBe(true);
    await workspace.startTimer(second.id);
    expect(workspace.timers().map((entry) => entry.taskId)).toEqual([first.id, second.id]);
  });

  test("time entries are added, edited and deleted by hand", async () => {
    const task = await workspace.addTask({ title: "Call" });
    clock = 10 * 60 * MINUTE;
    const entry = await workspace.addEntry({ taskId: task.id, startedAt: MINUTE, minutes: 45 });
    expect(entry.endedAt).toBe(46 * MINUTE);
    await workspace.updateEntry(entry.id, { note: "Plumber" });
    expect(workspace.entry(entry.id)?.note).toBe("Plumber");
    await expect(workspace.updateEntry(entry.id, { endedAt: 0 })).rejects.toThrow(
      "after the start"
    );
    expect(workspace.entry(entry.id)?.endedAt).toBe(46 * MINUTE);
    await workspace.deleteEntry(entry.id);
    expect(workspace.getState().timeEntries).toEqual([]);
    await workspace.undo();
    expect(workspace.entry(entry.id)?.note).toBe("Plumber");
  });

  test("deleting a task deletes its time and its subtasks' time", async () => {
    const parent = await workspace.addTask({ title: "Parent" });
    const child = await workspace.addTask({ title: "Child", parentId: parent.id });
    const other = await workspace.addTask({ title: "Other" });
    clock = 10 * 60 * MINUTE;
    await workspace.addEntry({ taskId: parent.id, startedAt: 0, minutes: 5 });
    await workspace.addEntry({ taskId: child.id, startedAt: 0, minutes: 5 });
    const kept = await workspace.addEntry({ taskId: other.id, startedAt: 0, minutes: 5 });
    await workspace.deleteTask(parent.id);
    expect(workspace.getState().timeEntries).toEqual([kept]);
    expect((await store.load()).timeEntries).toEqual([kept]);
    await workspace.undo();
    expect(workspace.getState().timeEntries).toHaveLength(3);
  });

  test("an estimate is set and cleared on the task", async () => {
    const task = await workspace.addTask({ title: "Estimate me" });
    await workspace.updateTask(task.id, { estimateMinutes: 90 });
    expect(workspace.task(task.id)?.estimateMinutes).toBe(90);
    await workspace.updateTask(task.id, { estimateMinutes: null });
    expect(workspace.task(task.id)?.estimateMinutes).toBeUndefined();
  });

  test("a timer needs a task that exists", async () => {
    await expect(workspace.startTimer("missing")).rejects.toThrow("no longer exists");
    await expect(workspace.stopTimer("missing")).rejects.toThrow("no longer exists");
  });
});
