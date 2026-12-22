import { describe, expect, test } from "@rstest/core";
import { isMac, isTyping, type KeyPress, keyText, match, taskKey } from "@web/shortcuts";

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
    expect(match(press("q"), null, false).action).toBe("quickAdd");
    expect(match(press("Q"), null, false).action).toBe("quickAdd");
    expect(match(press("?"), null, false).action).toBe("help");
    expect(match(press("/"), null, false).action).toBe("search");
    expect(match(press("/"), null, true).action).toBeNull();
    expect(match(press("x"), null, false).action).toBeNull();
  });

  test("g then a letter navigates", () => {
    const first = match(press("g"), null, false);
    expect(first).toEqual({ action: null, pending: "g" });
    expect(match(press("i"), "g", false).action).toBe("inbox");
    expect(match(press("t"), "g", false).action).toBe("today");
    expect(match(press("u"), "g", false).action).toBe("upcoming");
    expect(match(press("f"), "g", false).action).toBe("filters");
    expect(match(press("s"), "g", false).action).toBe("settings");
    expect(match(press("x"), "g", false)).toEqual({ action: null, pending: null });
    expect(match(press("t"), null, false).action).toBeNull();
  });

  test("v then a letter changes the view", () => {
    expect(match(press("v"), null, false)).toEqual({ action: null, pending: "v" });
    expect(match(press("b"), "v", false).action).toBe("view:board");
    expect(match(press("w"), "v", false).action).toBe("view:week");
    expect(match(press("i"), "v", false).action).toBeNull();
  });

  test("search and Ask AI also open while typing", () => {
    expect(match(press("k", { ctrlKey: true }), null, true).action).toBe("search");
    expect(match(press("j", { metaKey: true }), null, true).action).toBe("ask");
    expect(match(press("k"), null, true).action).toBeNull();
  });

  test("a key on a focused task acts on it", () => {
    expect(taskKey(press("e"))).toBe("complete");
    expect(taskKey(press("Delete"))).toBe("delete");
    expect(taskKey(press("2"))).toEqual({ priority: 2 });
    expect(taskKey(press("5"))).toBeNull();
    expect(taskKey(press("e", { ctrlKey: true }))).toBeNull();
  });

  test("Ctrl or Cmd with Z undoes", () => {
    expect(match(press("z", { ctrlKey: true }), null, false).action).toBe("undo");
    expect(match(press("z", { metaKey: true }), null, false).action).toBe("undo");
    expect(match(press("q", { ctrlKey: true }), null, false).action).toBeNull();
  });

  test("nothing fires while typing, composing, or after another handler", () => {
    expect(match(press("q"), null, true).action).toBeNull();
    expect(match(press("z", { ctrlKey: true }), null, true).action).toBeNull();
    expect(match(press("q", { isComposing: true }), null, false).action).toBeNull();
    expect(match(press("q", { defaultPrevented: true }), null, false).action).toBeNull();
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
