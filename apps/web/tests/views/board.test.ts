import { beforeAll, describe, expect, test } from "@rstest/core";
import { type Column, createSection, createTask, type Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import {
  boardOptions,
  cardOrder,
  columnKinds,
  dropIndex,
  dropMove,
  hasBoard,
  isBoard,
  nextColumn,
  shiftSection,
  toDefaults,
  toggleKey,
} from "@web/views/board";
import { defaultOptions } from "@web/views/options";

beforeAll(loadTestDomain);

function task(id: string, order: number): Task {
  return createTask({ projectId: "p", title: id, notes: "", due: null, order }, id, 1);
}

function column(key: string, ids: string[]): Column {
  return { key, title: key, count: ids.length, ids };
}

let tasks: Map<string, Task>;

beforeAll(() => {
  tasks = new Map([task("a", 1), task("b", 2), task("c", 3)].map((item) => [item.id, item]));
});
const columns = [column("p1", ["a", "b", "c"]), column("p2", [])];

describe("board options", () => {
  test("Today, projects, the Inbox, labels and filters can be boards", () => {
    expect(hasBoard("project:1")).toBe(true);
    expect(hasBoard("inbox")).toBe(true);
    expect(hasBoard("label:1")).toBe(true);
    expect(hasBoard("filter:1")).toBe(true);
    expect(hasBoard("today")).toBe(true);
    expect(hasBoard("completed")).toBe(false);
    expect(isBoard("completed", { ...defaultOptions("completed"), layout: "board" })).toBe(false);
    expect(isBoard("project:1", { ...defaultOptions("project:1"), layout: "board" })).toBe(true);
  });

  test("only project boards offer section columns", () => {
    expect(columnKinds("project:1")).toEqual(["section", "priority", "label", "due"]);
    expect(columnKinds("label:1")).toEqual(["priority", "label", "due"]);
  });

  test("options saved before boards get defaults, and a kind the view lacks falls back", () => {
    expect(boardOptions("project:1", defaultOptions("project:1"))).toEqual({
      columns: "section",
      collapsed: [],
    });
    expect(boardOptions("filter:1", defaultOptions("filter:1")).columns).toBe("due");
    const stored = {
      ...defaultOptions("label:1"),
      board: { columns: "section" as const, collapsed: ["x"] },
    };
    expect(boardOptions("label:1", stored)).toEqual({ columns: "due", collapsed: ["x"] });
  });

  test("collapsing toggles a key", () => {
    expect(toggleKey([], "p1")).toEqual(["p1"]);
    expect(toggleKey(["p1", "p2"], "p1")).toEqual(["p2"]);
  });
});

describe("dropping cards", () => {
  test("a card lands before the card it is over, or last on the column", () => {
    expect(dropIndex(columns[0] as Column, "c", "a", false)).toBe(0);
    expect(dropIndex(columns[0] as Column, "a", "b", true)).toBe(1);
    expect(dropIndex(columns[0] as Column, "x", null, false)).toBe(3);
    expect(dropIndex(columns[0] as Column, "x", "gone", false)).toBe(3);
  });

  test("its order sits between its new neighbours", () => {
    expect(cardOrder(["a", "b", "c"], "c", 0, tasks)).toBe(0);
    expect(cardOrder(["a", "b", "c"], "c", 1, tasks)).toBe(1.5);
    expect(cardOrder(["a", "b"], "c", 2, tasks)).toBe(3);
  });

  test("a drop becomes a move with the column and the order", () => {
    expect(
      dropMove(
        columns,
        { id: "c", column: "p1" },
        { type: "column", key: "p2" },
        false,
        true,
        tasks
      )
    ).toEqual({ id: "c", from: "p1", to: "p2", order: 0 });
    expect(
      dropMove(
        columns,
        { id: "a", column: "p1" },
        { type: "card", id: "c", column: "p1" },
        true,
        true,
        tasks
      )
    ).toEqual({ id: "a", from: "p1", to: "p1", order: 4 });
  });

  test("a sorted board only moves cards between columns", () => {
    const within = dropMove(
      columns,
      { id: "a", column: "p1" },
      { type: "card", id: "c", column: "p1" },
      true,
      false,
      tasks
    );
    expect(within).toBeNull();
    expect(
      dropMove(
        columns,
        { id: "a", column: "p1" },
        { type: "column", key: "p2" },
        false,
        false,
        tasks
      )
    ).toEqual({ id: "a", from: "p1", to: "p2", order: undefined });
    expect(
      dropMove(
        columns,
        { id: "a", column: "p1" },
        { type: "card", id: "a", column: "p1" },
        false,
        true,
        tasks
      )
    ).toBeNull();
    expect(
      dropMove(
        columns,
        { id: "a", column: "p1" },
        { type: "column", key: "gone" },
        false,
        true,
        tasks
      )
    ).toBeNull();
  });

  test("keyboard moves go to the next column and stop at the edges", () => {
    expect(nextColumn(columns, "p1", 1)).toBe("p2");
    expect(nextColumn(columns, "p1", -1)).toBeNull();
    expect(nextColumn(columns, "p2", 1)).toBeNull();
    expect(nextColumn(columns, "gone", 1)).toBeNull();
  });
});

describe("section columns", () => {
  const sections = () => [
    createSection({ projectId: "p", name: "A", order: 1 }, "a", 1),
    createSection({ projectId: "p", name: "B", order: 2 }, "b", 1),
    createSection({ projectId: "p", name: "C", order: 3 }, "c", 1),
  ];

  test("move one place left or right, not past the edges", () => {
    expect(shiftSection(sections(), "b", -1)).toBe(0);
    expect(shiftSection(sections(), "b", 1)).toBe(4);
    expect(shiftSection(sections(), "a", 1)).toBe(2.5);
    expect(shiftSection(sections(), "a", -1)).toBeNull();
    expect(shiftSection(sections(), "c", 1)).toBeNull();
    expect(shiftSection(sections(), "gone", 1)).toBeNull();
  });
});

describe("quick-add in a column", () => {
  test("the domain's context becomes the editor's defaults", () => {
    expect(
      toDefaults({ projectId: "p", sectionId: "s", labels: [], date: undefined, priority: 2 })
    ).toEqual({
      projectId: "p",
      sectionId: "s",
      labels: undefined,
      date: undefined,
      priority: 2,
      undated: undefined,
    });
    expect(toDefaults({ undated: true }).undated).toBe(true);
  });
});
