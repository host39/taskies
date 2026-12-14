// Smoke tests: every page renders inside the shell with real data, without a browser.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { AttachmentSection } from "@web/components/Attachments/AttachmentSection";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { localDate } from "@web/views/dates";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

let workspace: Workspace;
let projectId: string;
let labelId: string;
let filterId: string;
let sortedId: string;

beforeAll(async () => {
  await loadTestDomain();
  workspace = await Workspace.open(new MemoryStore());
  projectId = (await workspace.addProject("Widgets")).id;
  await workspace.addTask({ title: "Buy milk", due: { date: localDate(new Date()), time: null } });
  await workspace.addTask({ title: "Ship widgets", projectId });
  labelId = (await workspace.addLabel("errands", "teal")).id;
  await workspace.addProject({ name: "Gadgets", parentId: projectId, color: "blue" });
  const section = await workspace.addSection(projectId, "Later");
  const parent = await workspace.addTask({
    title: "Plan launch",
    projectId,
    sectionId: section.id,
    priority: 1,
    labels: [labelId],
  });
  await workspace.addTask({ title: "Book venue", parentId: parent.id });
  await workspace.addSection(projectId, "Someday");
  await workspace.addTask({
    title: "Water plants",
    due: { date: localDate(new Date()), time: null },
    recurrence: { rule: "FREQ=WEEKLY;BYDAY=MO,TH", fromCompletion: false },
  });
  const holidays = await workspace.addTask({ title: "Plan holidays" });
  await workspace.updateTask(holidays.id, { start: { date: "2999-01-01", time: null } });
  filterId = (await workspace.addFilter({ name: "Urgent", query: "p1, #Widgets", favorite: true }))
    .id;
  const sorted = await workspace.addProject("Sorted");
  sortedId = sorted.id;
  await workspace.addTask({ title: "Sorted task", projectId: sorted.id, priority: 2 });
  await workspace.setViewOptions(`project:${sorted.id}`, {
    sort: [{ key: "priority" }],
    group: "priority",
    showCompleted: false,
    flat: false,
    compact: true,
  });
  const done = await workspace.addTask({ title: "Filed taxes" });
  await workspace.toggleTask(done.id);
  const ship = workspace.getState().tasks.find((task) => task.title === "Ship widgets");
  if (ship) {
    await workspace.updateTask(ship.id, { estimateMinutes: 120 });
    await workspace.addEntry({ taskId: ship.id, startedAt: Date.now() - 60_000, minutes: 1 });
    await workspace.addAttachment(ship.id, {
      name: "Spec.pdf",
      type: "application/pdf",
      bytes: new TextEncoder().encode("%PDF").buffer,
    });
  }
  await workspace.startTimer(done.id);
});

function render(path: string): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={workspace}>
        <AppRouter notices={{ memory: false, persistence: "persisted" }} />
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

describe("pages", () => {
  test("the sign-in pages render outside the shell and do nothing on their own", () => {
    const callback = render("/auth/callback");
    expect(callback).toContain("Finishing sign-in");
    expect(callback).toContain('content="no-referrer"');
    expect(callback).not.toContain("Inbox");
    const link = render("/auth/email");
    expect(link).toContain("Reading the link");
    expect(link).not.toContain("Continue signing in");
  });

  test("Inbox lists its tasks with labelled checkboxes", () => {
    const html = render("/inbox");
    expect(html).toContain("Taskies | Inbox");
    expect(html).toContain('aria-label="Complete Buy milk"');
    expect(html).not.toContain("Ship widgets");
  });

  test("Today shows tasks due today with their project", () => {
    const html = render("/today");
    expect(html).toContain("Taskies | Today");
    expect(html).toContain("Buy milk");
  });

  test("Calendar shows the month with tasks, recurring ones on every date", () => {
    const html = render("/calendar");
    expect(html).toContain("Taskies | Calendar");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Buy milk");
    expect(html).toContain("Water plants, repeats");
    expect(html).toContain('aria-label="Move Buy milk to another day"');
    expect(html).toContain("Add task on");
  });

  test("Time reports the week by task with a CSV download and the running timer", () => {
    const html = render("/time");
    expect(html).toContain("Taskies | Time");
    expect(html).toContain("Download CSV");
    expect(html).toContain("Ship widgets");
    expect(html).toContain('id="running-timers"');
    expect(html).toContain("Stop timer on Filed taxes");
    expect(html).toContain('aria-pressed="true">Week');
    expect(html).toContain('aria-pressed="true">Task');
  });

  test("a running timer shows in the top bar on every page", () => {
    const html = render("/today");
    expect(html).toContain('aria-label="Running timer"');
    expect(html).toContain('aria-label="Pause timer"');
  });

  test("task rows show time spent against the estimate", () => {
    const html = render(`/projects/${projectId}`);
    expect(html).toContain("Time spent: ");
    expect(html).toContain("1m");
    expect(html).toContain("2h");
  });

  test("General holds the look, reminders and time tracking", () => {
    const html = render("/settings/general");
    expect(html).toContain(">General</h1>");
    expect(html).toContain(">Theme</h2>");
    expect(html).toContain(">Reminders</h2>");
    expect(html).toContain(">Time Tracking</h2>");
    expect(html).toContain("Allow Parallel Timers");
    expect(html).toContain('role="switch"');
    expect(html).toContain("Starting a timer stops the running one");
  });

  test("the sidebar links to the calendar", () => {
    expect(render("/inbox")).toContain('href="/calendar"');
  });

  test("Upcoming has a heading for each day", () => {
    const html = render("/upcoming");
    expect(html).toContain("Tomorrow");
    expect(html).toContain("Buy milk");
  });

  test("a project page lists its tasks", () => {
    const html = render(`/projects/${projectId}`);
    expect(html).toContain("Taskies | Widgets");
    expect(html).toContain("Ship widgets");
  });

  test("a project page groups tasks under sections and nests subtasks", () => {
    const html = render(`/projects/${projectId}`);
    expect(html).toContain("Later");
    expect(html).toContain("Someday");
    expect(html).toContain("Add section");
    expect(html).toContain('aria-label="Collapse Later"');
    expect(html).toContain('aria-label="Hide subtasks of Plan launch"');
    expect(html).toContain('data-priority="1"');
    expect(html).toContain("0/1");
    expect(html.indexOf("Ship widgets")).toBeLessThan(html.indexOf("Plan launch"));
    expect(html.indexOf("Plan launch")).toBeLessThan(html.indexOf("Book venue"));
  });

  test("the sidebar nests sub-projects and lists labels", () => {
    const html = render("/inbox");
    expect(html).toContain("Gadgets");
    expect(html).toContain('aria-label="Hide sub-projects of Widgets"');
    expect(html).toContain('id="labels-heading"');
    expect(html).toContain(`href="/labels/${labelId}"`);
  });

  test("a label page lists its tasks across projects, flat, with the parent", () => {
    const html = render(`/labels/${labelId}`);
    expect(html).toContain("Taskies | errands");
    expect(html).toContain("Plan launch");
    expect(html).not.toContain("Book venue");
    expect(render("/labels/missing")).toContain("This label does not exist");
  });

  test("the sidebar marks the active page", () => {
    expect(render("/today")).toMatch(
      /aria-current="page"[^>]*href="\/today"|href="\/today"[^>]*aria-current="page"/
    );
  });

  test("unknown addresses show the not-found page", () => {
    expect(render("/nope")).toContain("Page not found");
  });

  test("the sidebar lists saved filters with their counts and the More views", () => {
    const html = render("/inbox");
    expect(html).toContain('id="filters-heading"');
    expect(html).toContain(`href="/filters/${filterId}"`);
    expect(html).toContain('aria-label="Add filter"');
    expect(html).toContain("More");
  });

  test("a filter page shows one list per query, headed by its query", () => {
    const html = render(`/filters/${filterId}`);
    expect(html).toContain("Taskies | Urgent");
    expect(html).toContain("p1, #Widgets");
    expect(html).toContain("Plan launch");
    expect(html).toContain("Ship widgets");
    expect(html).toContain(">#Widgets</h2>");
    expect(render("/filters/missing")).toContain("This filter does not exist");
  });

  test("search shows matches and offers to save them as a filter", () => {
    const html = render("/search?q=milk");
    expect(html).toContain("Taskies | Search");
    expect(html).toContain("Buy milk");
    expect(html).not.toContain("Ship widgets");
    expect(html).toContain("Save as filter");
    expect(render("/search")).toContain("Search your tasks");
  });

  test("the built-in Completed, All tasks and No due date pages run their queries", () => {
    const completed = render("/completed");
    expect(completed).toContain("Taskies | Completed");
    expect(completed).toContain("Filed taxes");
    expect(completed).not.toContain("Buy milk");
    expect(render("/all")).toContain("Ship widgets");
    const undated = render("/no-date");
    expect(undated).toContain("Ship widgets");
    expect(undated).not.toContain("Buy milk");
  });

  test("a recurring task shows its repeat next to the due date", () => {
    const html = render("/today");
    expect(html).toContain("Water plants");
    expect(html).toContain("repeats Every week on Mon, Thu");
  });

  test("tasks starting later stay out of the Inbox", () => {
    expect(render("/inbox")).not.toContain("Plan holidays");
    expect(render("/all")).toContain("Plan holidays");
  });

  test("a sorted project shows groups without a banner, and no drag", () => {
    const html = render(`/projects/${sortedId}`);
    expect(html).not.toContain("drag is off");
    expect(html).not.toContain("Back to manual order");
    expect(html).toContain("Priority 2");
    expect(html).not.toContain('aria-label="Move Sorted task"');
  });

  test("list pages have a view options menu", () => {
    for (const page of ["/inbox", "/today", "/upcoming", `/projects/${projectId}`]) {
      expect(render(page)).toContain('aria-label="View options"');
    }
  });

  test("Settings lists its sections as rows that open them", () => {
    const html = render("/settings");
    expect(html).toContain("Taskies | Settings");
    for (const section of ["general", "accounts", "defaults", "backup", "assistant", "about"]) {
      expect(html).toContain(`href="/settings/${section}"`);
    }
    for (const gone of ["look", "reminders", "time"]) {
      expect(html).not.toContain(`href="/settings/${gone}"`);
    }
    expect(html).toContain("General");
    expect(html).toContain("System theme, reminders at");
    expect(html).toContain("Everything stays on this device");
    // AI apps (MCP) are only in the desktop app.
    expect(html).not.toContain('href="/settings/ai-apps"');
    expect(html).not.toContain("Allow Parallel Timers");
  });

  test("a settings section has a way back and its own title", () => {
    const html = render("/settings/general");
    expect(html).toContain("Taskies | General");
    expect(html).toContain('aria-label="Back"');
    expect(html).toContain('href="/settings"');
    for (const theme of ["System", "Light", "Dark"]) {
      expect(html).toContain(`value="${theme.toLowerCase()}"`);
      expect(html).toContain(theme);
    }
  });

  test("About shows the version and the source code", () => {
    const html = render("/settings/about");
    expect(html).toContain("Taskies | About");
    expect(html).toContain("Version ");
    expect(html).toContain('href="https://github.com/host39/taskies"');
  });

  test("an unknown settings section goes back to the list", () => {
    const html = render("/settings/nothing");
    expect(html).not.toContain("Taskies | Settings");
    expect(html).not.toContain('aria-label="Back"');
  });

  test("Settings offers backup download and import", () => {
    const html = render("/settings/backup");
    expect(html).toContain("Taskies | Backup and Restore");
    expect(html).toContain("Download Backup");
    expect(html).toContain("Import Backup");
    expect(html).toContain("Encrypt with a Password");
    expect(html).toContain('href="/settings"');
  });
});

describe("task defaults", () => {
  test("Settings lists every task default with a reset button", () => {
    const html = render("/settings/defaults");
    expect(html).toContain("Taskies | Task Defaults");
    expect(html).toContain("Task Defaults");
    expect(html).toContain("Reset to App Defaults");
    for (const field of [
      "Project",
      "Labels",
      "Due Date",
      "Due Time",
      "Start Date",
      "Start Time",
      "Repeat",
      "Notes Template",
      "Reminders",
      "Ring Mode",
    ]) {
      expect(html).toContain(field);
    }
    expect(html).toContain('href="/settings"');
  });

  test("the editor starts from the defaults and the view", () => {
    const ui: Ui = {
      today: "2026-12-04",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      showHelp: () => undefined,
      notify: () => undefined,
      run: async () => true,
    };
    const html = renderToString(
      <MemoryRouter>
        <WorkspaceContext.Provider value={workspace}>
          <UiContext.Provider value={ui}>
            <TaskEditor
              defaults={{ date: "2026-12-04", labels: [labelId] }}
              onCancel={() => undefined}
              pickProject
            />
          </UiContext.Provider>
        </WorkspaceContext.Provider>
      </MemoryRouter>
    );
    expect(html).toContain('value="2026-12-04"');
    expect(html).toContain("Labels: errands");
    expect(html).toContain('aria-label="Task name"');
  });
});

describe("attachments", () => {
  test("task rows show a paperclip and the panel lists the files", () => {
    expect(render(`/projects/${projectId}`)).toContain("Attachments: </span>1");
    const ship = workspace.getState().tasks.find((task) => task.title === "Ship widgets");
    if (!ship) throw new Error("missing task");
    const ui: Ui = {
      today: "2026-12-04",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      showHelp: () => undefined,
      notify: () => undefined,
      run: async () => true,
    };
    const html = renderToString(
      <WorkspaceContext.Provider value={workspace}>
        <UiContext.Provider value={ui}>
          <AttachmentSection task={ship} attach={() => undefined} />
        </UiContext.Provider>
      </WorkspaceContext.Provider>
    );
    expect(html).toContain("Spec.pdf");
    expect(html).toContain("4 B");
    expect(html).toContain('aria-label="Download Spec.pdf"');
    expect(html).toContain('aria-label="Delete Spec.pdf"');
    expect(html).toContain("Attach Files");
    expect(html).toContain("Files stay on this device.");
  });
});

describe("boards", () => {
  let boardId: string;
  let dueBoardId: string;

  beforeAll(async () => {
    const project = await workspace.addProject("Board");
    boardId = project.id;
    const doing = await workspace.addSection(boardId, "Doing");
    await workspace.addSection(boardId, "Done soon");
    const card = await workspace.addTask({
      title: "Card in doing",
      projectId: boardId,
      sectionId: doing.id,
      due: { date: "2000-01-01", time: null },
    });
    await workspace.addTask({ title: "Card step", parentId: card.id });
    await workspace.addTask({ title: "Loose card", projectId: boardId });
    await workspace.setViewOptions(`project:${boardId}`, {
      ...workspace.viewOptions(`project:${boardId}`),
      sort: [],
      group: "none",
      showCompleted: false,
      flat: false,
      compact: false,
      layout: "board",
      board: { columns: "section", collapsed: [] },
    });
    dueBoardId = (await workspace.addFilter({ name: "Due board", query: "#Board" })).id;
    await workspace.setViewOptions(`filter:${dueBoardId}`, {
      sort: [],
      group: "none",
      showCompleted: false,
      flat: true,
      compact: false,
      layout: "board",
      board: { columns: "due", collapsed: ["later"] },
    });
  });

  test("a project board has a column per section, with counts and quick-add", () => {
    const html = render(`/projects/${boardId}`);
    expect(html).toContain('class="board"');
    expect(html).toContain("No section");
    expect(html).toContain("Doing");
    expect(html).toContain("Done soon");
    expect(html).toContain('aria-label="Collapse Doing"');
    expect(html).toContain('aria-label="Options for section Doing"');
    expect(html).toContain('aria-label="Complete Card in doing"');
    expect(html).toContain("data-overdue");
    expect(html).toContain("0/1");
    // The subtask rides on its parent's card.
    expect(html).not.toContain('aria-label="Complete Card step"');
    expect(html).toContain("Add section");
    expect(html).toContain('aria-label="Next column"');
    expect(html.indexOf("Loose card")).toBeLessThan(html.indexOf("Card in doing"));
  });

  test("every board column renders for a phone to swipe between, each marked for the switcher", () => {
    const html = render(`/projects/${boardId}`);
    expect(html).not.toContain("hidden md:flex");
    expect(html).toContain('data-column-key="');
    expect(html.match(/data-column-key="/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("a saved filter opens as a board by due date, with collapsed columns", () => {
    const html = render(`/filters/${dueBoardId}`);
    expect(html).toContain("Overdue");
    expect(html).toContain("This week");
    expect(html).toContain('aria-label="Expand Later"');
    expect(html).toContain("Card in doing");
  });

  test("other lists stay lists", () => {
    expect(render(`/projects/${projectId}`)).not.toContain('class="board"');
  });
});
