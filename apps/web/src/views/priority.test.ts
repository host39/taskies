import { describe, expect, test } from "@rstest/core";
import { COLORS, colorHex, colorLabel, DEFAULT_COLOR } from "@web/views/colors";
import { priorityColor, priorityTag, toPriority } from "@web/views/priority";

describe("priority", () => {
  test("p1 to p3 have colours and tags; p4 and bad values are none", () => {
    expect(priorityColor(1)).toBe("var(--p1)");
    expect(priorityColor(3)).toBe("var(--p3)");
    expect(priorityColor(4)).toBe("var(--faint)");
    expect(toPriority(0)).toBe(4);
    expect(toPriority(9)).toBe(4);
    expect(priorityTag(2)).toBe("P2");
    expect(priorityTag(4)).toBe("");
  });
});

describe("colors", () => {
  test("every palette name the domain allows has a colour", () => {
    expect(COLORS.map((color) => color.name)).toEqual([
      "red",
      "orange",
      "yellow",
      "olive",
      "green",
      "teal",
      "sky",
      "blue",
      "violet",
      "grape",
      "magenta",
      "grey",
    ]);
    expect(colorHex("blue")).toBe("#4073ff");
    expect(colorHex("")).toBe(DEFAULT_COLOR);
    expect(colorLabel("sky")).toBe("Sky blue");
    expect(colorLabel("")).toBe("Default");
  });
});
