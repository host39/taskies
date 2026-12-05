import { describe, expect, test } from "@rstest/core";
import { linkActions } from "@web/routes/path";

describe("linkActions", () => {
  test("reads a task to open and quick add, keeping other parameters", () => {
    expect(linkActions("?task=abc&q=milk")).toEqual({ task: "abc", add: false, rest: "?q=milk" });
    expect(linkActions("?add=1")).toEqual({ task: null, add: true, rest: "" });
    expect(linkActions("")).toEqual({ task: null, add: false, rest: "" });
  });
});
