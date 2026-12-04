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

beforeAll(async () => {
  await loadTestDomain();
  workspace = await Workspace.open(new MemoryStore());
  projectId = (await workspace.addProject("Widgets")).id;
  await workspace.addTask({ title: "Buy milk", due: { date: localDate(new Date()), time: null } });
  await workspace.addTask({ title: "Ship widgets", projectId });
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

  test("the sidebar marks the active page", () => {
    expect(render("/today")).toMatch(
      /aria-current="page"[^>]*href="\/today"|href="\/today"[^>]*aria-current="page"/
    );
  });

  test("unknown addresses show the not-found page", () => {
    expect(render("/nope")).toContain("Page not found");
  });
});
