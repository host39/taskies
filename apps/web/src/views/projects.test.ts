import { beforeAll, describe, expect, test } from "@rstest/core";
import { createInbox, createProject } from "@taskies/wasm";
import { loadTestDomain } from "@web/testing/domain";
import { moveTargets, projectOptions, projectRows } from "@web/views/projects";

beforeAll(loadTestDomain);

describe("projects", () => {
  test("rows nest sub-projects, skip the Inbox, and honour collapse", () => {
    const projects = [
      createInbox("inbox", 1),
      createProject({ name: "B", order: 1 }, "b", 1),
      createProject({ name: "A", order: 0 }, "a", 1),
      createProject({ name: "A1", parentId: "a", order: 0 }, "a1", 1),
    ];
    expect(projectRows(projects).map((row) => [row.project.id, row.depth, row.children])).toEqual([
      ["a", 0, 1],
      ["a1", 1, 0],
      ["b", 0, 0],
    ]);
    expect(projectRows(projects, new Set(["a"])).map((row) => row.project.id)).toEqual(["a", "b"]);
    expect(moveTargets(projects, "a1").map((target) => target.id)).toEqual([null, "a", "b"]);
    expect(projectOptions(projects).map((option) => option.id)).toEqual(["inbox", "a", "a1", "b"]);
  });
});
