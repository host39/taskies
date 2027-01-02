// Smoke tests: every page renders inside the shell with real data, without a browser.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { createAccount } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { renderPage } from "@test/render";
import { AttachmentSection } from "@web/components/Attachments/AttachmentSection";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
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
    layout: "list",
    board: { columns: "section", collapsed: [] },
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

function render(path: string, current = workspace, sync: Sync | null = null): Promise<string> {
  return renderPage(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={current}>
        <SyncContext.Provider value={sync}>
          <AppRouter notices={{ memory: false, persistence: "persisted" }} />
        </SyncContext.Provider>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

describe("pages", () => {
  test("the sign-in pages render outside the shell and do nothing on their own", async () => {
    const callback = await render("/auth/callback");
    expect(callback).toContain("Finishing sign-in");
    expect(callback).toContain('content="no-referrer"');
    expect(callback).not.toContain("Inbox");
    const link = await render("/auth/email");
    expect(link).toContain("Reading the link");
    expect(link).not.toContain("Continue signing in");
  });

  test("a stored invalid task leaves Today, Inbox and account removal available", async () => {
    const store = new MemoryStore();
    const original = await Workspace.open(store);
    const valid = await original.addTask({
      title: "Keep this task",
      due: { date: localDate(new Date()), time: null },
    });
    await store.write(
      { tasks: { put: [{ ...valid, id: "unfinished", title: "" }] } },
      {
        accounts: {
          put: [
            {
              id: "a1",
              name: "Work",
              kind: "taskies",
              url: "https://tasks.example",
              username: "",
              order: 0,
              state: {},
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
      }
    );
    const recovered = await Workspace.open(store);
    const sync = await Sync.open(recovered, store, {});
    expect(await render("/today", recovered, sync)).toContain("Keep this task");
    expect(await render("/inbox", recovered, sync)).toContain(
      "original data is still on this device"
    );
    expect(await render("/settings/accounts?account=a1", recovered, sync)).toContain("Remove Work");
  });

  test("Inbox lists its tasks with labelled checkboxes", async () => {
    const html = await render("/inbox");
    expect(html).toContain("Taskies | Inbox");
    expect(html).toContain('aria-label="Complete Buy milk"');
    expect(html).not.toContain("Ship widgets");
  });

  test("mixed views and search offer Local and every connected Source", async () => {
    const store = new MemoryStore();
    const current = await Workspace.open(store);
    await current.addTask({ title: "Local Inbox Task" });
    const accounts = [
      ["Work", "alex"],
      ["Work", "sam"],
      ["Personal", "me"],
    ].map(([name, username], order) =>
      createAccount(
        { kind: "caldav", name, url: "https://caldav.example", username, order },
        username,
        1
      )
    );
    await store.write({}, { accounts: { put: accounts } });
    const sync = await Sync.open(current, store, {});
    for (const route of [
      "/today",
      "/upcoming",
      "/all",
      "/completed",
      "/no-date",
      "/search?q=calendar",
    ]) {
      const html = await render(route, current, sync);
      expect(html).toContain('aria-label="Source"');
      expect(html).toContain('value="local">Local');
      expect(html).toContain('value="account:alex">Work · alex · caldav.example');
      expect(html).toContain('value="account:sam">Work · sam · caldav.example');
      expect(html).toContain('value="account:me">Personal');
    }
    const inbox = await render("/inbox", current, sync);
    expect(inbox).toContain("Local Inbox Task");
    expect(inbox).not.toContain('aria-label="Source"');
    const search = await render("/search?q=local", current, sync);
    expect(search).not.toContain('aria-label="Show"');
    expect(search).not.toContain('aria-label="Project"');
    expect(await render("/today")).not.toContain('aria-label="Source"');
  });

  test("Today shows tasks due today with their project", async () => {
    const html = await render("/today");
    expect(html).toContain("Taskies | Today");
    expect(html).toContain("Buy milk");
  });

  test("Upcoming shows the week as cards with recurring task controls", async () => {
    const html = await render("/upcoming");
    expect(html).toContain("Taskies | Upcoming");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Buy milk");
    expect(html).toContain('aria-label="Complete Water plants"');
    expect(html).toContain('data-repeating="true"');
    expect(html).toContain('aria-label="Move Buy milk to another day"');
    expect(html).toContain("Add Task on");
  });

  test("Time reports the week by task with a CSV download and the running timer", async () => {
    const html = await render("/time");
    expect(html).toContain("Taskies | Time");
    expect(html).toContain("Download CSV");
    expect(html).toContain("Ship widgets");
    expect(html).toContain('id="running-timers"');
    expect(html).toContain("Stop timer on Filed taxes");
    expect(html).toContain('aria-pressed="true">Week');
    expect(html).toContain('aria-pressed="true">Task');
  });

  test("a running timer shows in the top bar on every page", async () => {
    const html = await render("/today");
    expect(html).toContain('aria-label="Running timer"');
    expect(html).toContain('aria-label="Pause timer"');
  });

  test("task rows show time spent against the estimate", async () => {
    const html = await render(`/projects/${projectId}`);
    expect(html).toContain("Time spent: ");
    expect(html).toContain("1m");
    expect(html).toContain("2h");
  });

  test("General holds the look, reminders and time tracking", async () => {
    const html = await render("/settings/general");
    expect(html).toContain(">Appearance</h2>");
    expect(html).toContain("Density");
    expect(html).toContain(">Reminders</h2>");
    expect(html).toContain(">Time Tracking</h2>");
    expect(html).toContain("Allow Parallel Timers");
    expect(html).toContain('role="switch"');
    expect(html).toContain("Starting a timer stops the running one");
  });

  test("a project page lists its tasks", async () => {
    const html = await render(`/projects/${projectId}`);
    expect(html).toContain("Taskies | Widgets");
    expect(html).toContain("Ship widgets");
  });

  test("a project page groups tasks under sections and nests subtasks", async () => {
    const html = await render(`/projects/${projectId}`);
    expect(html).toContain("Later");
    expect(html).toContain("Someday");
    expect(html).toContain("Add Section");
    expect(html).toContain('aria-label="Collapse Later"');
    expect(html).toContain('aria-label="Hide subtasks of Plan launch"');
    expect(html).toContain('data-priority="1"');
    expect(html).toContain("0/1");
    expect(html.indexOf("Ship widgets")).toBeLessThan(html.indexOf("Plan launch"));
    expect(html.indexOf("Plan launch")).toBeLessThan(html.indexOf("Book venue"));
  });

  test("the sidebar nests sub-projects", async () => {
    const html = await render("/inbox");
    expect(html).toContain("Gadgets");
    expect(html).toContain('aria-label="Hide sub-projects of Widgets"');
  });

  test("a label page lists its tasks across projects, flat, with the parent", async () => {
    const html = await render(`/labels/${labelId}`);
    expect(html).toContain("Taskies | errands");
    expect(html).toContain("Plan launch");
    expect(html).not.toContain("Book venue");
    expect(await render("/labels/missing")).toContain("This label does not exist");
  });

  test("the sidebar marks the active page", async () => {
    expect(await render("/today")).toMatch(
      /aria-current="page"[^>]*href="\/today"|href="\/today"[^>]*aria-current="page"/
    );
  });

  test("unknown addresses show the not-found page", async () => {
    expect(await render("/nope")).toContain("Page not found");
  });

  test("Filters and Labels lists both, with the built-in views", async () => {
    const html = await render("/filters");
    expect(html).toContain("Taskies | Filters and Labels");
    expect(html).toContain(`href="/filters/${filterId}"`);
    expect(html).toContain(`href="/labels/${labelId}"`);
    for (const view of ["/all", "/no-date", "/completed", "/time"]) {
      expect(html).toContain(`href="${view}"`);
    }
  });

  test("a filter page shows one list per query, headed by its query", async () => {
    const html = await render(`/filters/${filterId}`);
    expect(html).toContain("Taskies | Urgent");
    expect(html).toContain("p1, #Widgets");
    expect(html).toContain("Plan launch");
    expect(html).toContain("Ship widgets");
    expect(html).toContain(">#Widgets</h2>");
    expect(await render("/filters/missing")).toContain("This filter does not exist");
  });

  test("search shows matches and offers to save them as a filter", async () => {
    const html = await render("/search?q=milk");
    expect(html).toContain("Taskies | Search");
    expect(html).toContain("Buy milk");
    expect(html).not.toContain("Ship widgets");
    expect(html).toContain("Save as Filter");
    expect(await render("/search")).toContain("Search your tasks");
  });

  test("the built-in Completed, All tasks and No due date pages run their queries", async () => {
    const completed = await render("/completed");
    expect(completed).toContain("Taskies | Completed");
    expect(completed).toContain("Filed taxes");
    expect(completed).not.toContain("Buy milk");
    expect(await render("/all")).toContain("Ship widgets");
    const undated = await render("/no-date");
    expect(undated).toContain("Ship widgets");
    expect(undated).not.toContain("Buy milk");
  });

  test("a recurring task describes its schedule on the completion control", async () => {
    const html = await render("/today");
    expect(html).toContain("Water plants");
    expect(html).toMatch(/aria-description="[^"]*Every week on Mon, Thu"/);
  });

  test("tasks starting later stay out of the Inbox", async () => {
    expect(await render("/inbox")).not.toContain("Plan holidays");
    expect(await render("/all")).toContain("Plan holidays");
  });

  test("a sorted project shows groups without a banner, and no drag", async () => {
    const html = await render(`/projects/${sortedId}`);
    expect(html).not.toContain("drag is off");
    expect(html).not.toContain("Back to manual order");
    expect(html).toContain("Priority 2");
    expect(html).not.toContain('aria-label="Move Sorted task"');
  });

  test("list pages have a view options menu", async () => {
    for (const page of ["/inbox", "/today", `/projects/${projectId}`]) {
      expect(await render(page)).toContain('aria-label="View Options, Sort: ');
    }
  });

  test("Settings lists its sections beside the first one", async () => {
    const html = await render("/settings");
    expect(html).toContain("Taskies | General");
    for (const section of ["general", "home", "accounts", "backup", "defaults", "apps", "about"]) {
      expect(html).toContain(`href="/settings/${section}"`);
    }
    for (const gone of ["look", "reminders", "time", "assistant"]) {
      expect(html).not.toContain(`href="/settings/${gone}"`);
    }
    expect(html).toContain("Allow Parallel Timers");
    expect(await render("/settings/home")).toContain("Home Sections");
    expect(await render("/settings/apps")).toContain("Linking needs a Taskies account.");
  });

  test("a settings section has its own title and marks its row", async () => {
    const html = await render("/settings/general");
    expect(html).toContain("Taskies | General");
    expect(html).toMatch(/aria-current="page"[^>]*href="\/settings\/general"/);
    for (const theme of ["System", "Light", "Dark"]) {
      expect(html).toContain(`value="${theme.toLowerCase()}"`);
      expect(html).toContain(theme);
    }
  });

  test("About shows the version and the source code", async () => {
    const html = await render("/settings/about");
    expect(html).toContain("Taskies | About");
    expect(html).toContain("Version ");
    expect(html).toContain('href="https://github.com/host39/taskies"');
  });

  test("an unknown settings section goes back to the list", async () => {
    const html = await render("/settings/nothing");
    expect(html).not.toContain("Taskies | Settings");
    expect(html).not.toContain('aria-label="Back"');
  });

  test("Settings offers backup download and import", async () => {
    const html = await render("/settings/backup");
    expect(html).toContain("Taskies | Backup and Restore");
    expect(html).toContain("Download Backup");
    expect(html).toContain("Import Backup");
    expect(html).toContain("Encrypt with a Password");
  });
});

describe("task defaults", () => {
  test("Settings lists every task default with a reset button", async () => {
    const html = await render("/settings/defaults");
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
  });

  test("the editor starts from the defaults and the view", () => {
    const ui: Ui = {
      deleteRecords: () => undefined,
      today: "2026-12-04",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      openSearch: () => undefined,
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
              onSaved={() => undefined}
            />
          </UiContext.Provider>
        </WorkspaceContext.Provider>
      </MemoryRouter>
    );
    expect(html).toContain("Today");
    expect(html).toMatch(/@(<!-- -->)?errands/);
    expect(html).toContain('aria-label="Task name"');
  });
});

describe("attachments", () => {
  test("task rows show a paperclip and the panel lists the files", async () => {
    expect(await render(`/projects/${projectId}`)).toContain("Attachments: </span>1");
    const ship = workspace.getState().tasks.find((task) => task.title === "Ship widgets");
    if (!ship) throw new Error("missing task");
    const ui: Ui = {
      deleteRecords: () => undefined,
      today: "2026-12-04",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      openSearch: () => undefined,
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
    expect(html).toContain('aria-label="Add Attachment"');
    expect(html).not.toContain("Files stay on this device.");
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

  test("a project board has a column per section, with counts and quick-add", async () => {
    const html = await render(`/projects/${boardId}`);
    expect(html).toContain('class="board"');
    expect(html).toContain("No Section");
    expect(html).toContain("Doing");
    expect(html).toContain("Done soon");
    expect(html).toContain('aria-label="Collapse Doing"');
    expect(html).toContain('aria-label="Options for section Doing"');
    expect(html).toContain('aria-label="Complete Card in doing"');
    expect(html).toContain("data-overdue");
    expect(html).toContain("0/1");
    // The subtask rides on its parent's card.
    expect(html).not.toContain('aria-label="Complete Card step"');
    expect(html).toContain("Add Section");
    expect(html).toContain('aria-label="Next column"');
    expect(html.indexOf("Loose card")).toBeLessThan(html.indexOf("Card in doing"));
  });

  test("every board column renders for a phone to swipe between, each marked for the switcher", async () => {
    const html = await render(`/projects/${boardId}`);
    expect(html).not.toContain("hidden md:flex");
    expect(html).toContain('data-column-key="');
    expect(html.match(/data-column-key="/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("a saved filter opens as a board by due date, with collapsed columns", async () => {
    const html = await render(`/filters/${dueBoardId}`);
    expect(html).toContain("Overdue");
    expect(html).toContain("This Week");
    expect(html).toContain('aria-label="Expand Later"');
    expect(html).toContain("Card in doing");
  });

  test("other lists stay lists", async () => {
    expect(await render(`/projects/${projectId}`)).not.toContain('class="board"');
  });
});
