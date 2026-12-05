import { beforeAll, describe, expect, test } from "@rstest/core";
import { createTask, type Project, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { LIMIT, snapshot } from "@web/widgets/snapshot";

const TODAY = "2026-12-04";

function project(id: string, name: string, order: number, inbox = false): Project {
  return { id, name, parentId: null, color: "", inbox, order, createdAt: 1, updatedAt: 1 };
}

function task(
  id: string,
  date: string | null,
  projectId = "inbox",
  extra: Partial<Task> = {}
): Task {
  const created = createTask(
    { projectId, title: id, notes: "", due: date ? { date, time: null } : null, order: 0 },
    id,
    1
  );
  return { ...created, ...extra };
}

const projects = [project("inbox", "Inbox", 0, true), project("work", "Work", 1)];

beforeAll(async () => {
  await loadTestDomain();
});

function ids(tasks: { id: string }[]): string[] {
  return tasks.map((item) => item.id);
}

describe("widget snapshot", () => {
  test("lists Today, Upcoming, Inbox, then each project", () => {
    const result = snapshot({ tasks: [], projects, sections: [] }, TODAY);
    expect(result.generated).toBe(TODAY);
    expect(result.lists.map((list) => [list.id, list.name, list.route])).toEqual([
      ["today", "Today", "/today"],
      ["upcoming", "Upcoming", "/upcoming"],
      ["inbox", "Inbox", "/inbox"],
      ["work", "Work", "/projects/work"],
    ]);
  });

  test("today holds overdue tasks first, then today's, without done or later ones", () => {
    const tasks = [
      task("now", TODAY, "work"),
      task("late", "2026-12-01"),
      task("soon", "2026-12-06"),
      task("done", TODAY, "inbox", { completedAt: 2 }),
    ];
    const today = snapshot({ tasks, projects, sections: [] }, TODAY).lists[0];
    expect(ids(today?.tasks ?? [])).toEqual(["late", "now"]);
    expect(today?.tasks[1]).toEqual({
      id: "now",
      title: "now",
      date: TODAY,
      time: null,
      priority: 4,
      project: "Work",
      recurring: false,
    });
  });

  test("upcoming holds overdue tasks, then the next 7 days by date", () => {
    const tasks = [
      task("week", "2026-12-10"),
      task("far", "2026-12-11"),
      task("soon", "2026-12-06"),
      task("late", "2026-12-01"),
    ];
    const upcoming = snapshot({ tasks, projects, sections: [] }, TODAY).lists[1];
    expect(ids(upcoming?.tasks ?? [])).toEqual(["late", "soon", "week"]);
  });

  test("projects list open top-level tasks by section", () => {
    const tasks = [
      task("in-section", null, "work", { sectionId: "s1" }),
      task("loose", null, "work"),
      task("child", null, "work", { parentId: "loose" }),
      task("waits", null, "work", { start: { date: "2026-12-20", time: null } }),
    ];
    const sections = [
      { id: "s1", projectId: "work", name: "Later", order: 0, createdAt: 1, updatedAt: 1 },
    ];
    const work = snapshot({ tasks, projects, sections }, TODAY).lists[3];
    expect(ids(work?.tasks ?? [])).toEqual(["loose", "in-section"]);
  });

  test("times drop seconds and recurring tasks are marked", () => {
    const tasks = [
      task("daily", TODAY, "inbox", {
        due: { date: TODAY, time: "09:30:00" },
        recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
      }),
    ];
    const item = snapshot({ tasks, projects, sections: [] }, TODAY).lists[0]?.tasks[0];
    expect(item?.time).toBe("09:30");
    expect(item?.recurring).toBe(true);
  });

  test("a list carries at most LIMIT tasks and counts the rest", () => {
    const tasks = Array.from({ length: LIMIT + 5 }, (_, index) => task(`t${index}`, null));
    const inbox = snapshot({ tasks, projects, sections: [] }, TODAY).lists[2];
    expect(inbox?.tasks).toHaveLength(LIMIT);
    expect(inbox?.total).toBe(LIMIT + 5);
  });
});
