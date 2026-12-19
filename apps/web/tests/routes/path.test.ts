import { describe, expect, test } from "@rstest/core";
import { linkActions } from "@web/routes/path";

describe("linkActions", () => {
  test("leaves account setup routes to the settings page", () => {
    for (const kind of ["new", "taskies", "caldav", "etesync", "webdav", "davx"]) {
      const rest = `?add=${kind}`;
      expect(linkActions(rest)).toEqual({ task: null, add: false, rest });
    }
  });
  test("reads a task to open and quick add, keeping other parameters", () => {
    expect(linkActions("?task=abc&q=milk")).toEqual({ task: "abc", add: false, rest: "?q=milk" });
    expect(linkActions("?add=1")).toEqual({ task: null, add: true, rest: "" });
    expect(linkActions("")).toEqual({ task: null, add: false, rest: "" });
  });
});
