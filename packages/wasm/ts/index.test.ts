import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  appDefaults,
  blockers,
  boardColumns,
  boardPrefill,
  calendarCounts,
  calendarDays,
  calendarRange,
  checkFilter,
  cleanDefaults,
  completeAll,
  completeForever,
  completeTask,
  completeTree,
  createEntry,
  createProject,
  createTask,
  describeRecurrence,
  entryDuration,
  type FilterData,
  FilterSyntaxError,
  loadDomain,
  moveCard,
  nextOccurrence,
  occurrences,
  parseDuration,
  parseFilter,
  parseQuickAdd,
  parseRrule,
  pauseTimer,
  planHabit,
  printFilter,
  recurrencePresets,
  reopenTask,
  rescheduleTask,
  resolveDefaults,
  resumeTimer,
  runFilter,
  searchTasks,
  setRecurrence,
  startTimer,
  stopTimer,
  type Task,
  timeCsv,
  timePeriod,
  timeSummary,
  timeTotals,
  toRrule,
  updateProject,
  updateTask,
} from "#ts/index";

beforeAll(async () => {
  const bytes = await readFile(new URL("../pkg/taskies_wasm_bg.wasm", import.meta.url));
  await loadDomain({ module_or_path: bytes });
});

describe("domain in WebAssembly", () => {
  test("creates, edits, completes and reopens a task", () => {
    const task = createTask(
      { projectId: "inbox", title: "  Buy milk ", notes: "", due: null, order: 1 },
      "t1",
      100
    );
    expect(task).toMatchObject({ id: "t1", title: "Buy milk", completedAt: null, createdAt: 100 });

    const dated = updateTask(task, { due: { date: "2026-12-24", time: null } }, 200);
    expect(dated.due).toEqual({ date: "2026-12-24", time: null });

    const done = completeTask(dated, 300);
    expect(done.completedAt).toBe(300);
    expect(reopenTask(done, 400).completedAt).toBeNull();
  });

  test("weekly habits count completed days and daily slots before advancing", () => {
    const monday = "2024-02-26";
    const schedules = [
      {
        starts: monday,
        cadence: "weekly" as const,
        days: [],
        target: 1,
        perDay: 2,
        rule: "FREQ=WEEKLY",
      },
    ];
    expect(planHabit(schedules, [monday], monday)).toEqual({
      date: monday,
      rule: "FREQ=WEEKLY",
      remaining: 1,
    });
    expect(planHabit(schedules, [monday, monday], monday)?.date).toBe("2024-03-04");
  });

  test("preserves links when editing a task or project", () => {
    const links = [
      { app: "habits" as const, server: "https://habits.example", id: "h1" },
      { app: "milestones" as const, server: "http://localhost:3000", id: "m1" },
    ];
    const project = createProject({ name: "Work", order: 0 }, "p1", 100);
    const task = createTask(
      { projectId: project.id, title: "Buy milk", notes: "", due: null, order: 0 },
      "t1",
      100
    );

    const duplicate = [...links, links[0]];
    expect(() => updateTask({ ...task, links: duplicate }, { title: "Phone" }, 200)).toThrow();
    expect(() => updateProject({ ...project, links: duplicate }, { name: "Home" }, 200)).toThrow();
    expect(updateTask({ ...task, links }, { title: "Buy bread" }, 200)).toMatchObject({
      title: "Buy bread",
      links,
    });
    expect(updateProject({ ...project, links }, { name: "Personal" }, 200)).toMatchObject({
      name: "Personal",
      links,
    });
  });

  test("throws the domain's message for invalid input", () => {
    expect(() =>
      createTask({ projectId: "inbox", title: " ", notes: "", due: null, order: 0 }, "t1", 1)
    ).toThrow("title: must not be empty");
  });
});

describe("optional inputs", () => {
  test("undefined fields count as missing", () => {
    const task = createTask(
      {
        projectId: "inbox",
        title: "Task",
        notes: "",
        due: null,
        order: 0,
        labels: undefined,
        priority: undefined,
      },
      "t1",
      1
    );
    expect(task.labels).toEqual([]);
    expect(task.priority).toBe(4);
  });
});

function task(id: string, fields: Partial<Task> = {}): Task {
  return {
    id,
    projectId: "work",
    sectionId: null,
    parentId: null,
    title: id,
    notes: "",
    due: null,
    priority: 4,
    labels: [],
    completedAt: null,
    order: 0,
    createdAt: 0,
    updatedAt: 0,
    ...fields,
  };
}

const data: FilterData = {
  projects: [
    {
      id: "inbox",
      name: "Inbox",
      parentId: null,
      color: "",
      inbox: true,
      order: 0,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: "work",
      name: "Work",
      parentId: null,
      color: "",
      inbox: false,
      order: 1,
      createdAt: 0,
      updatedAt: 0,
    },
  ],
  sections: [],
  labels: [{ id: "l1", name: "Café", color: "", order: 0, createdAt: 0, updatedAt: 0 }],
  tasks: [
    task("late", { due: { date: "2026-12-03", time: null }, priority: 1 }),
    task("today", { due: { date: "2026-12-04", time: null }, priority: 2, labels: ["l1"] }),
    task("soon", { due: { date: "2026-12-09", time: null }, title: "Crème brûlée" }),
    task("inbox", { projectId: "inbox" }),
    task("done", { due: { date: "2026-12-04", time: null }, completedAt: 5 }),
  ],
};

const options = { today: "2026-12-04", now: "12:00:00", offsetMinutes: 60 };

describe("filters in WebAssembly", () => {
  test("parses and prints a query", () => {
    const filters = parseFilter("#Work & (today | overdue), p1");
    expect(filters).toHaveLength(2);
    expect(filters[1]).toEqual({ kind: "priority", level: 1 });
    expect(printFilter(filters)).toBe("#Work & (today | overdue), p1");
  });

  test("throws FilterSyntaxError with UTF-16 positions", () => {
    let caught: unknown;
    try {
      parseFilter("#Café 🎉 & due before:");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FilterSyntaxError);
    const error = caught as FilterSyntaxError;
    expect(error.message).toBe("Expected a date after due before:");
    expect([error.start, error.end]).toEqual([11, 22]);
  });

  test("runs, sorts and groups each query", () => {
    const result = runFilter(parseFilter("today | overdue, ##Work, completed"), data, {
      ...options,
      sort: [{ key: "priority", descending: true }],
      group: "due",
    });
    expect(result).toEqual([
      [
        { key: "overdue", title: "Overdue", ids: ["late"] },
        { key: "today", title: "Today", ids: ["today"] },
      ],
      [
        { key: "overdue", title: "Overdue", ids: ["late"] },
        { key: "today", title: "Today", ids: ["today"] },
        { key: "next-7-days", title: "Next 7 days", ids: ["soon"] },
      ],
      [{ key: "today", title: "Today", ids: ["done"] }],
    ]);
    const plain = runFilter(parseFilter("#inbox"), data, { ...options, sort: undefined });
    expect(plain).toEqual([[{ key: "all", title: "All", ids: ["inbox"] }]]);
  });

  test("warns about names that match nothing", () => {
    expect(checkFilter(parseFilter("#Work | #Nope & @café"), data)).toEqual([
      { kind: "project", name: "Nope", message: "No project is named Nope" },
    ]);
  });

  test("searches titles and labels without accents", () => {
    expect(searchTasks("CREME", data, options)).toEqual(["soon"]);
    expect(searchTasks("cafe", data, options)).toEqual(["today"]);
    expect(searchTasks("", data, options)).toEqual([]);
  });
});

describe("recurrence in WebAssembly", () => {
  const due = { date: "2026-12-04", time: null };
  const local = "2026-12-04T09:00:00";

  test("completing a recurring task moves it and keeps it open", () => {
    const repeating = setRecurrence(
      task("r"),
      { rule: "FREQ=WEEKLY;BYDAY=TH,MO", fromCompletion: false },
      "2026-12-04",
      10
    );
    expect(repeating.due).toEqual(due);
    expect(repeating.recurrence).toEqual({
      rule: "FREQ=WEEKLY;BYDAY=MO,TH",
      fromCompletion: false,
    });

    const child = task("child", { parentId: "r", completedAt: 15 });
    const result = completeTree([repeating, child], "r", 20, local);
    expect(result.rescheduled).toEqual({ date: "2026-12-07", time: null });
    // The done subtask reopens for the next occurrence.
    expect(result.changed.map((t) => [t.id, t.completedAt])).toEqual([
      ["r", null],
      ["child", null],
    ]);
    expect(result.changed[0]).toMatchObject({
      id: "r",
      completedAt: null,
      due: result.rescheduled,
    });
  });

  test("a parent completes only once its subtasks are done", () => {
    const open = [task("a"), task("b", { parentId: "a" })];
    expect(blockers(open, "a")).toEqual(["b"]);
    expect(() => completeTree(open, "a", 20, local)).toThrow("finish it first");
    const done = [task("a"), task("b", { parentId: "a", completedAt: 15 })];
    expect(blockers(done, "a")).toEqual([]);
    const result = completeTree(done, "a", 20, local);
    expect(result.rescheduled).toBeNull();
    expect(result.changed.map((t) => [t.id, t.completedAt])).toEqual([["a", 20]]);
  });

  test("complete all completes a blocked parent with its open subtasks", () => {
    const open = [task("a"), task("b", { parentId: "a" })];
    const result = completeAll(open, "a", 20, local);
    expect(result.rescheduled).toBeNull();
    expect(result.changed.map((t) => [t.id, t.completedAt])).toEqual([
      ["a", 20],
      ["b", 20],
    ]);
  });

  test("complete forever stops the repeats", () => {
    const repeating = task("r", { due, recurrence: { rule: "FREQ=DAILY", fromCompletion: false } });
    const result = completeForever([repeating], "r", 30, local);
    expect(result.changed[0]).toMatchObject({ recurrence: null, completedAt: 30 });
  });

  test("rejects rules it cannot repeat by", () => {
    expect(() =>
      setRecurrence(
        task("r"),
        { rule: "FREQ=YEARLY;BYMONTH=2", fromCompletion: false },
        "2026-12-04",
        1
      )
    ).toThrow("recurrence: BYMONTH is not supported");
  });

  test("describes, presets, next dates and occurrences", () => {
    const haircut = { rule: "FREQ=WEEKLY;INTERVAL=4", fromCompletion: true };
    expect(describeRecurrence(haircut)).toBe("Every 4 weeks after completion");
    expect(nextOccurrence(due, haircut, "2026-12-10T18:00:00")).toEqual({
      date: "2027-01-07",
      time: null,
    });
    expect(
      nextOccurrence(due, { rule: "FREQ=DAILY;COUNT=1", fromCompletion: false }, local)
    ).toBeNull();
    expect(recurrencePresets(due).map((preset) => preset.label)).toContain(
      "Every month on the first Friday"
    );
    const daily = task("d", {
      due,
      recurrence: { rule: "FREQ=DAILY;COUNT=3", fromCompletion: false },
    });
    expect(occurrences(daily, "2026-12-01", "2026-12-31")).toEqual([
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ]);
  });

  test("lays tasks out on a calendar", () => {
    expect(calendarRange("week", "2026-12-04")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(calendarRange("month", "2026-12-04", 7)).toEqual({
      from: "2026-11-29",
      to: "2027-01-09",
    });
    expect(calendarRange("year", "2026-12-04")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(() => calendarRange("week", "2026-12-04", 8)).toThrow("weekStart");

    const weekly = task("w", { due, recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false } });
    const days = calendarDays([weekly], "2026-12-01", "2026-12-14", "2026-12-04");
    expect(days).toHaveLength(14);
    const shown = days.flatMap((day) => day.entries.map((entry) => [entry.date, entry.projected]));
    expect(shown).toEqual([
      ["2026-12-04", false],
      ["2026-12-11", true],
    ]);
    const counts = calendarCounts([weekly], "2026-12-01", "2026-12-14", "2026-12-04", {
      completed: false,
    });
    expect(counts[3]).toBe(1);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(2);

    const timed = task("t", { due: { date: "2026-12-04", time: "09:30:00" } });
    expect(rescheduleTask(timed, "2026-12-09", 50)).toMatchObject({
      due: { date: "2026-12-09", time: "09:30:00" },
      updatedAt: 50,
    });
  });

  test("reads and writes the CalDAV wire form", () => {
    const parsed = parseRrule("RRULE:FREQ=MONTHLY;BYDAY=-1FR");
    expect(parsed).toEqual({ rule: "FREQ=MONTHLY;BYDAY=-1FR", fromCompletion: false });
    expect(toRrule(parsed)).toBe("FREQ=MONTHLY;BYDAY=-1FR");
  });

  test("parses quick-add text with string offsets", () => {
    const projects = [
      {
        id: "home",
        name: "Home",
        parentId: null,
        color: "",
        inbox: false,
        order: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    const text = "☕ Pay rent every month on the 1st #Home @bills p1";
    const found = parseQuickAdd(text, {
      projects,
      sections: [],
      labels: [],
      today: "2026-12-04",
      now: "12:00:00",
    });
    expect(found.fields.title).toBe("☕ Pay rent");
    expect(found.fields.projectId).toBe("home");
    expect(found.fields.priority).toBe(1);
    expect(found.newLabels).toEqual(["bills"]);
    expect(found.fields.recurrence).toEqual({
      rule: "FREQ=MONTHLY;BYMONTHDAY=1",
      fromCompletion: false,
    });
    expect(found.fields.due).toEqual({ date: "2027-01-01", time: null });
    // "☕" is two UTF-16 units: offsets index the JavaScript string.
    expect(found.tokens.map((token) => text.slice(token.start, token.end))).toEqual([
      "every month on the 1st",
      "#Home",
      "@bills",
      "p1",
    ]);
    const kept = parseQuickAdd(text, {
      projects,
      sections: [],
      labels: [],
      today: "2026-12-04",
      now: "12:00:00",
      ignore: [found.tokens[3] ?? { start: 0, end: 0 }],
    });
    expect(kept.fields.priority).toBeUndefined();
    expect(kept.fields.title).toBe("☕ Pay rent p1");
  });

  test("resolves defaults in order and checks them", () => {
    const catalog = { projects: [], sections: [], labels: [] };
    const task = resolveDefaults(
      {
        global: {
          due: { kind: "tomorrow" },
          dueTime: { kind: "at", time: "09:00:00" },
          priority: 3,
        },
        context: { date: "2026-12-10" },
        typed: { title: "Plan", priority: 1, due: undefined },
      },
      catalog,
      "2026-12-04"
    );
    expect(task).toMatchObject({
      title: "Plan",
      priority: 1,
      due: { date: "2026-12-10", time: "09:00:00" },
    });
    expect(appDefaults().reminders).toEqual([]);
    expect(() => cleanDefaults({ priority: 7 })).toThrow("priority");
  });
});

describe("boards in WebAssembly", () => {
  const make = (id: string, date: string | null) =>
    createTask(
      {
        projectId: "inbox",
        title: id,
        notes: "",
        due: date ? { date, time: null } : null,
        order: 0,
      },
      id,
      1
    );
  const scope = { today: "2026-12-04" };

  test("splits tasks into due columns", () => {
    const columns = boardColumns(
      [make("a", "2026-12-01"), make("b", "2026-12-06"), make("c", null)],
      "due",
      scope
    );
    expect(columns.map((column) => [column.key, column.ids])).toEqual([
      ["overdue", ["a"]],
      ["today", []],
      ["this-week", ["b"]],
      ["later", []],
      ["no-date", ["c"]],
    ]);
  });

  test("moves a card and pre-fills a column", () => {
    const [moved] = moveCard(
      [make("a", null)],
      "due",
      { id: "a", from: "no-date", to: "later" },
      scope,
      5
    );
    expect(moved?.due).toEqual({ date: "2026-12-07", time: null });
    expect(boardPrefill("priority", "p2", undefined, scope)).toMatchObject({ priority: 2 });
    expect(() => boardColumns([], "due", { ...scope, weekStart: 9 })).toThrow("weekStart");
  });
});

describe("time tracking in WebAssembly", () => {
  const MINUTE = 60_000;
  const t0 = Date.UTC(2026, 11, 4, 9);

  test("a timer runs from its stored start, pauses and stops", () => {
    const task = createTask(
      { projectId: "inbox", title: "Write", notes: "", due: null, order: 0 },
      "t1",
      1
    );
    const [timer] = startTimer([], task.id, "e1", t0, false);
    if (!timer) throw new Error("no timer");
    expect(entryDuration(timer, t0 + 5 * MINUTE)).toBe(5 * MINUTE);
    const paused = pauseTimer(timer, t0 + 5 * MINUTE);
    const [resumed] = resumeTimer([paused], "e1", t0 + 15 * MINUTE, false);
    if (!resumed) throw new Error("not resumed");
    const stopped = stopTimer(resumed, t0 + 20 * MINUTE);
    expect(entryDuration(stopped, t0 + 99 * MINUTE)).toBe(10 * MINUTE);
    expect(timeTotals([task], [stopped], t0)).toEqual({
      t1: { own: 10 * MINUTE, total: 10 * MINUTE },
    });
  });

  test("manual entries, reports, CSV and durations", () => {
    const task = createTask(
      { projectId: "inbox", title: "Call, then write", notes: "", due: null, order: 0 },
      "t1",
      1
    );
    const entry = createEntry({ taskId: "t1", startedAt: t0, minutes: 30 }, "e1", t0 + 60 * MINUTE);
    expect(() => createEntry({ taskId: "t1", startedAt: t0, endedAt: t0 }, "e2", t0)).toThrow(
      "after the start"
    );
    const range = timePeriod("week", "2026-12-04");
    expect(range).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    const scope = { ...range, offsetMinutes: 0, now: t0 + 60 * MINUTE };
    const summary = timeSummary([task], [entry], "task", scope);
    expect(summary.total).toBe(30 * MINUTE);
    expect(summary.rows).toEqual([
      { key: "t1", total: 30 * MINUTE, days: [0, 0, 0, 0, 30 * MINUTE, 0, 0] },
    ]);
    const csv = timeCsv({ tasks: [task], projects: [], labels: [], timeEntries: [entry] }, scope);
    expect(csv.split("\r\n")[1]).toBe(
      '2026-12-04,2026-12-04 09:00,2026-12-04 09:30,0:30:00,0.50,"Call, then write",,,'
    );
    expect(parseDuration("1h 30m")).toBe(90);
    expect(() => parseDuration("soon")).toThrow();
  });

  test("filters count time spent when given the entries", () => {
    const task = createTask(
      { projectId: "inbox", title: "Long", notes: "", due: null, order: 0 },
      "t1",
      1
    );
    const entry = createEntry(
      { taskId: "t1", startedAt: t0, minutes: 90 },
      "e1",
      t0 + 2 * 60 * MINUTE
    );
    const data = { projects: [], sections: [], labels: [], tasks: [task], timeEntries: [entry] };
    const options = { today: "2026-12-04", now: "12:00:00", offsetMinutes: 0, instant: t0 };
    const ids = (query: string) =>
      runFilter(parseFilter(query), data, options).flatMap((groups) =>
        groups.flatMap((group) => group.ids)
      );
    expect(ids("spent over: 1h")).toEqual(["t1"]);
    expect(ids("spent over: 2h")).toEqual([]);
  });
});
