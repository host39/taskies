import { describe, expect, test } from "@rstest/core";
import { type Place, step } from "@web/back";

const at = (place: Partial<Place>): Place => ({
  overlay: false,
  drawer: false,
  index: 0,
  pathname: "/inbox",
  ...place,
});

describe("back button", () => {
  test("closes the top overlay first, then the drawer, without leaving the screen", () => {
    expect(step(at({ overlay: true, drawer: true, index: 2 }))).toBe("overlay");
    expect(step(at({ drawer: true, index: 2 }))).toBe("drawer");
  });

  test("retraces visited screens, then leaves the app from the home screen", () => {
    expect(step(at({ index: 2, pathname: "/settings/sync" }))).toBe("history");
    expect(step(at({ index: 1, pathname: "/settings" }))).toBe("history");
    expect(step(at({ index: 0 }))).toBe("exit");
    expect(step(at({ index: undefined, pathname: "/" }))).toBe("exit");
  });

  test("goes home from a screen opened with nothing behind it, as from a widget", () => {
    expect(step(at({ index: undefined, pathname: "/projects/abc" }))).toBe("home");
    expect(step(at({ index: 0, pathname: "/today" }))).toBe("home");
  });
});
