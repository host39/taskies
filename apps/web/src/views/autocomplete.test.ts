import { describe, expect, test } from "@rstest/core";
import { accept, complete, escapeName, wordAt } from "@web/views/autocomplete";

const NAMES = {
  projects: ["Work", "Work stuff", "R&D", "Home"],
  sections: ["Next", "Later"],
  labels: ["home", "errand"],
};

describe("autocomplete", () => {
  test("finds the word at the caret between operators", () => {
    expect(wordAt("today & #Wo", 11)).toEqual({ start: 8, end: 11 });
    expect(wordAt("(p1 | @ho) & x", 9)).toEqual({ start: 6, end: 9 });
    expect(wordAt("#R\\&D", 5)).toEqual({ start: 0, end: 5 });
  });

  test("suggests projects, sections and labels by their sigil", () => {
    expect(complete("today & #Wo", 11, NAMES)?.items.map((item) => item.label)).toEqual([
      "#Work",
      "#Work stuff",
    ]);
    expect(complete("##r", 3, NAMES)?.items[0]?.insert).toBe("##R\\&D");
    expect(complete("/n", 2, NAMES)?.items.map((item) => item.label)).toEqual(["/Next"]);
    expect(complete("p1 & @", 6, NAMES)?.items.map((item) => item.label)).toEqual([
      "@home",
      "@errand",
    ]);
    expect(complete("#in", 3, NAMES)?.items[0]?.label).toBe("#Inbox");
  });

  test("suggests keywords and hides a word that is already complete", () => {
    expect(complete("due b", 5, NAMES)?.items.map((item) => item.insert)).toEqual(["due before: "]);
    expect(complete("today", 5, NAMES)).toBeNull();
    expect(complete("", 0, NAMES)).toBeNull();
    expect(complete("p1 & ", 5, NAMES)).toBeNull();
  });

  test("accepting replaces the whole word and puts the caret after it", () => {
    const query = "p1 & #wo | today";
    const completion = complete(query, 7, NAMES);
    if (!completion) throw new Error("expected suggestions");
    const item = completion.items[0];
    if (!item) throw new Error("expected an item");
    expect(accept(query, completion, item)).toEqual({ query: "p1 & #Work | today", caret: 10 });
  });

  test("escapes special characters in names", () => {
    expect(escapeName("A (big) | B, C & D\\")).toBe("A \\(big\\) \\| B\\, C \\& D\\\\");
  });
});
