// Smoke tests: every page renders inside the shell with real data, without a browser.

import { beforeAll, describe, expect, test } from "@rstest/core";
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
});
