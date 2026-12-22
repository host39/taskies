import { describe, expect, test } from "@rstest/core";
import { DEFAULT_HOME, parseHome } from "@web/views/home";

describe("Home's sections", () => {
  test("nothing stored, or text that is no JSON, gives the defaults", () => {
    expect(parseHome(null)).toEqual(DEFAULT_HOME);
    expect(parseHome("{")).toEqual(DEFAULT_HOME);
  });

  test("keeps the stored order, with missing sections last and unknown ones left out", () => {
    const stored = { order: ["today", "gone", "overdue", "today"], hidden: ["sync", "gone"] };
    const home = parseHome(JSON.stringify(stored));
    expect(home.order).toEqual(["today", "overdue", "next", "timer", "habits", "sync"]);
    expect(home.hidden).toEqual(["sync"]);
  });

  test("looks ahead only as far as the menu offers", () => {
    expect(parseHome('{"days":14}').days).toBe(14);
    expect(parseHome('{"days":15}').days).toBe(7);
  });
});
