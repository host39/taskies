import { beforeAll, expect, test } from "@rstest/core";
import { createInbox, createProject } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { assistantView } from "@web/assistant/view";
import { emptySnapshot } from "@web/store/types";
import { NO_SCOPE } from "@web/views/scope";

beforeAll(loadTestDomain);

test("describes the visible calendar period and its filters without leaking a hidden project", () => {
  const project = {
    id: "redacted",
    name: "Private plans",
    inbox: false,
    color: "",
    parentId: null,
    order: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  const snapshot = { ...emptySnapshot(), projects: [project] };
  const calendar = {
    page: "Upcoming" as const,
    mode: "week",
    from: "2026-12-14",
    to: "2026-12-20",
    selected: "2026-12-18",
    filter: { ...NO_SCOPE, projectId: project.id, priority: 1 },
  };
  expect(assistantView("/upcoming", "", snapshot, calendar, new Set())).toMatchObject({
    page: "Upcoming",
    mode: "week",
    from: calendar.from,
    to: calendar.to,
    selected: calendar.selected,
    filters: { project: { name: project.name, id: project.id }, priority: 1 },
  });
  const hidden = assistantView("/upcoming", "", snapshot, calendar, new Set([project.id]));
  expect(hidden).toMatchObject({ filters: { projectHidden: true, priority: 1 } });
  expect(JSON.stringify(hidden)).not.toContain(project.name);
  expect(JSON.stringify(hidden)).not.toContain(project.id);
});

test("describes a source using only projects visible to the assistant", () => {
  const snapshot = {
    ...emptySnapshot(),
    projects: [
      createInbox("inbox", 0),
      createProject({ name: "First Calendar", account: "work", order: 0 }, "first", 0),
      createProject({ name: "Second Calendar", account: "work", order: 1 }, "second", 0),
      createProject({ name: "Personal Calendar", account: "personal", order: 2 }, "personal", 0),
    ],
  };
  const details = {
    page: "Filtered" as const,
    pathname: "/today",
    filter: { ...NO_SCOPE, accountId: "work" },
  };
  const view = assistantView("/today", "", snapshot, details, new Set(["second"]));
  expect(view).toMatchObject({
    page: "Today",
    filters: { source: { local: false, projectIds: ["first"] } },
  });
  expect(JSON.stringify(view)).not.toContain("Second Calendar");
  expect(assistantView("/search", "?q=calendar", snapshot, details, new Set())).toMatchObject({
    page: "Search",
    query: "calendar",
    filters: undefined,
  });
});
