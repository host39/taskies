import { expect, test } from "@rstest/core";
import { assistantView } from "@web/assistant/view";
import { emptySnapshot } from "@web/store/types";
import { NO_FILTER } from "@web/views/calendar";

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
    page: "Calendar" as const,
    mode: "week",
    from: "2026-12-14",
    to: "2026-12-20",
    selected: "2026-12-18",
    filter: { ...NO_FILTER, projectId: project.id, priority: 1 },
  };
  expect(assistantView("/calendar", "", snapshot, calendar, new Set())).toMatchObject({
    page: "Calendar",
    mode: "week",
    from: calendar.from,
    to: calendar.to,
    selected: calendar.selected,
    filters: { project: { name: project.name, id: project.id }, priority: 1 },
  });
  const hidden = assistantView("/calendar", "", snapshot, calendar, new Set([project.id]));
  expect(hidden).toMatchObject({ filters: { projectHidden: true, priority: 1 } });
  expect(JSON.stringify(hidden)).not.toContain(project.name);
  expect(JSON.stringify(hidden)).not.toContain(project.id);
});
