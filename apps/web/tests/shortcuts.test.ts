import { describe, expect, test } from "@rstest/core";
import { isMac, isTyping, type KeyPress, keyText, match } from "@web/shortcuts";

function press(key: string, extra: Partial<KeyPress> = {}): KeyPress {
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
    ...extra,
  };
}

describe("shortcuts", () => {
  test("single keys", () => {
    expect(match(press("q"), false, false).action).toBe("quickAdd");
    expect(match(press("Q"), false, false).action).toBe("quickAdd");
    expect(match(press("?"), false, false).action).toBe("help");
    expect(match(press("/"), false, false).action).toBe("search");
    expect(match(press("/"), false, true).action).toBeNull();
    expect(match(press("x"), false, false).action).toBeNull();
  });

  test("g then a letter navigates", () => {
    const first = match(press("g"), false, false);
    expect(first).toEqual({ action: null, pending: true });
    expect(match(press("i"), true, false).action).toBe("inbox");
    expect(match(press("t"), true, false).action).toBe("today");
    expect(match(press("u"), true, false).action).toBe("upcoming");
    expect(match(press("c"), true, false).action).toBe("calendar");
    expect(match(press("x"), true, false)).toEqual({ action: null, pending: false });
    expect(match(press("t"), false, false).action).toBeNull();
  });

  test("Ctrl or Cmd with Z undoes", () => {
    expect(match(press("z", { ctrlKey: true }), false, false).action).toBe("undo");
    expect(match(press("z", { metaKey: true }), false, false).action).toBe("undo");
    expect(match(press("q", { ctrlKey: true }), false, false).action).toBeNull();
  });

  test("nothing fires while typing, composing, or after another handler", () => {
    expect(match(press("q"), false, true).action).toBeNull();
    expect(match(press("z", { ctrlKey: true }), false, true).action).toBeNull();
    expect(match(press("q", { isComposing: true }), false, false).action).toBeNull();
    expect(match(press("q", { defaultPrevented: true }), false, false).action).toBeNull();
  });

  test("isTyping knows text fields from other controls", () => {
    expect(isTyping({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(isTyping({ tagName: "INPUT", type: "date" })).toBe(true);
    expect(isTyping({ tagName: "INPUT", type: "checkbox" })).toBe(false);
    expect(isTyping({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTyping({ tagName: "SELECT" })).toBe(true);
    expect(isTyping({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isTyping({ tagName: "BUTTON" })).toBe(false);
    expect(isTyping(null)).toBe(false);
  });

  test("Mac key names", () => {
    expect(isMac("MacIntel")).toBe(true);
    expect(isMac("Linux x86_64")).toBe(false);
    expect(keyText("Ctrl+Z", true)).toBe("Cmd+Z");
    expect(keyText("Ctrl+Z", false)).toBe("Ctrl+Z");
  });
});
