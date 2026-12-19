import { afterEach, describe, expect, test } from "@rstest/core";
import {
  addRecent,
  historyOn,
  loadRecent,
  RECENT_LIMIT,
  rememberSearch,
  setHistory,
} from "@web/views/searches";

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

  describe("history setting", () => {
    const saved = globalThis.localStorage;
    afterEach(() => {
      Object.defineProperty(globalThis, "localStorage", { value: saved, configurable: true });
    });

    test("off keeps nothing and forgets what was kept; on keeps searches again", () => {
      const items = new Map<string, string>();
      const storage = {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
      };
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
      expect(historyOn()).toBe(true);
      rememberSearch("milk");
      expect(loadRecent()).toEqual(["milk"]);
      setHistory(false);
      expect(historyOn()).toBe(false);
      expect(loadRecent()).toEqual([]);
      expect(rememberSearch("eggs")).toEqual([]);
      setHistory(true);
      expect(loadRecent()).toEqual([]);
      rememberSearch("eggs");
      expect(loadRecent()).toEqual(["eggs"]);
    });
  });
});
