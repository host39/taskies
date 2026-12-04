import { describe, expect, test } from "@rstest/core";
import { addRecent, RECENT_LIMIT } from "@web/views/searches";

describe("recent searches", () => {
  test("newest first, without blank or duplicate entries", () => {
    let list: string[] = [];
    for (const query of ["milk", " eggs ", "", "MILK"]) list = addRecent(list, query);
    expect(list).toEqual(["MILK", "eggs"]);
  });

  test("keeps the last eight", () => {
    let list: string[] = [];
    for (let index = 0; index < 12; index += 1) list = addRecent(list, `q${index}`);
    expect(list).toHaveLength(RECENT_LIMIT);
    expect(list[0]).toBe("q11");
    expect(list.at(-1)).toBe("q4");
  });
});
