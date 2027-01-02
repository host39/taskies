import { beforeAll, describe, expect, test } from "@rstest/core";
import { createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { counts, dueTone, inProject, todaySections, upcomingDays } from "@web/views/select";

const TODAY = "2026-12-04";

function task(id: string, date: string | null, projectId = "inbox", done = false): Task {
  const created = createTask(
    { projectId, title: id, notes: "", due: date ? { date, time: null } : null, order: 0 },
    id,
    1
  );
  return done ? { ...created, completedAt: 2 } : created;
}

let tasks: Task[] = [];

beforeAll(async () => {
  await loadTestDomain();
  tasks = [
    task("late", "2026-12-01"),
    task("now", TODAY, "work"),
    task("soon", "2026-12-06"),
    task("far", "2026-12-20"),
    task("someday", null),
    task("done-today", TODAY, "inbox", true),
  ];
});

describe("views", () => {
  test("today lists overdue first, apart from today's tasks", () => {
    const sections = todaySections(tasks, TODAY);
    expect(sections.overdue.map((item) => item.id)).toEqual(["late"]);
    expect(sections.today.map((item) => item.id)).toEqual(["now"]);
  });

  test("show completed adds the completed tasks the view would hold", () => {
    expect(todaySections(tasks, TODAY, true).today.map((item) => item.id)).toEqual([
      "now",
      "done-today",
    ]);
  });

  test("date views follow a new day and a completed task", () => {
    const next = "2026-12-05";
    expect(todaySections(tasks, next).overdue.map((item) => item.id)).toEqual(["late", "now"]);
    const changed = tasks.map((item) => (item.id === "now" ? { ...item, completedAt: 2 } : item));
    expect(todaySections(changed, TODAY).today).toEqual([]);
    expect(todaySections(changed, TODAY, true).today.map((item) => item.id)).toEqual([
      "now",
      "done-today",
    ]);
  });

  test("upcoming groups by day and keeps empty days", () => {
    const days = upcomingDays(tasks, TODAY, [TODAY, "2026-12-05", "2026-12-06"]);
    expect(days.map((day) => day.tasks.map((item) => item.id))).toEqual([["now"], [], ["soon"]]);
  });

  test("projects list open tasks, then completed ones on request", () => {
    expect(inProject(tasks, "inbox").map((item) => item.id)).toEqual([
      "late",
      "soon",
      "far",
      "someday",
    ]);
    expect(inProject(tasks, "inbox", true).at(-1)?.id).toBe("done-today");
  });

  test("due tones", () => {
    expect(tasks.map((item) => dueTone(item, TODAY))).toEqual([
      "overdue",
      "today",
      "later",
      "later",
      "later",
      "today",
    ]);
  });

  test("sidebar counts open tasks only", () => {
    const result = counts(tasks, TODAY, "inbox");
    expect(result.inbox).toBe(4);
    expect(result.today).toBe(2);
    expect(result.projects.get("work")).toBe(1);
  });
});
