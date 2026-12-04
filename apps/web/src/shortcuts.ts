// The keyboard shortcuts: one list that both binds the keys (`components/Shell/useShortcuts`)
// and draws the help dialog (`components/Shortcuts/ShortcutsDialog`). Pure functions, so tests
// check every rule without a browser.

export type Action =
  | "quickAdd"
  | "help"
  | "inbox"
  | "today"
  | "upcoming"
  | "calendar"
  | "undo"
  | "sidebar"
  | "search";

export type Shortcut = {
  action: Action;
  /** The keys as the help dialog shows them, pressed in order ("g", "i"). */
  keys: string[];
  label: string;
};

export const SHORTCUTS: readonly Shortcut[] = [
  { action: "quickAdd", keys: ["q"], label: "Add a task" },
  { action: "inbox", keys: ["g", "i"], label: "Go to Inbox" },
  { action: "today", keys: ["g", "t"], label: "Go to Today" },
  { action: "upcoming", keys: ["g", "u"], label: "Go to Upcoming" },
  { action: "calendar", keys: ["g", "c"], label: "Go to Calendar" },
  { action: "search", keys: ["/"], label: "Search tasks" },
  { action: "sidebar", keys: ["m"], label: "Show or hide the sidebar" },
  { action: "undo", keys: ["Ctrl+Z"], label: "Undo the last action" },
  { action: "help", keys: ["?"], label: "Show keyboard shortcuts" },
];

/** Keys on a focused task row (`components/TaskRow`) or board card, listed in the help dialog. */
export const ROW_SHORTCUTS: readonly { keys: string[]; label: string }[] = [
  { keys: ["Ctrl+]"], label: "Make subtask of the task above" },
  { keys: ["Ctrl+["], label: "Move out of parent" },
  { keys: ["Space"], label: "Pick up or drop a dragged row (on its handle)" },
  { keys: ["Ctrl+←"], label: "Move a board card to the column on the left" },
  { keys: ["Ctrl+→"], label: "Move a board card to the column on the right" },
];

/** Keys on the Calendar page (`routes/calendar`), listed in the help dialog. */
export const CALENDAR_SHORTCUTS: readonly { keys: string[]; label: string }[] = [
  { keys: ["n"], label: "Calendar: next week, month or year" },
  { keys: ["p"], label: "Calendar: previous week, month or year" },
  { keys: ["."], label: "Calendar: go to today" },
  { keys: ["1"], label: "Calendar: week view" },
  { keys: ["2"], label: "Calendar: month view" },
  { keys: ["3"], label: "Calendar: year view" },
  { keys: ["Arrows"], label: "Calendar: move between days" },
];

/** The part of a key press a shortcut reads. */
export type KeyPress = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "defaultPrevented"
>;

type Target = {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
} | null;

const NOT_TEXT = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color"]);

/** Whether a key press's target takes typing (a text field, a select, or editable content). */
export function isTyping(target: Target | EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as Exclude<Target, null>;
  if (element.isContentEditable) return true;
  const tag = element.tagName?.toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && !NOT_TEXT.has(element.type ?? "text");
}

const SEQUENCES: Record<string, Action> = {
  i: "inbox",
  t: "today",
  u: "upcoming",
  c: "calendar",
};

/** Keys that act on their own, by `KeyboardEvent.key` (letters in lower case). */
const SINGLE: Record<string, Action> = { q: "quickAdd", m: "sidebar", "?": "help", "/": "search" };

/** The result of a key press: the action it names, and whether it starts a `g` sequence. */
export type Match = { action: Action | null; pending: boolean };

/**
 * What `press` does. `pending` is true when the previous press was a `g` that is still waiting
 * for its second key. Nothing fires while typing, while an input method composes, or once
 * something else took the key.
 */
export function match(press: KeyPress, pending: boolean, typing: boolean): Match {
  const none = { action: null, pending: false };
  if (press.defaultPrevented || press.isComposing || typing) return none;
  const key = press.key.toLowerCase();
  if ((press.ctrlKey || press.metaKey) && !press.altKey) {
    return key === "z" ? { action: "undo", pending: false } : none;
  }
  if (press.ctrlKey || press.metaKey || press.altKey) return none;
  if (pending) return { action: SEQUENCES[key] ?? null, pending: false };
  if (key === "g") return { action: null, pending: true };
  return { action: SINGLE[key] ?? null, pending: false };
}

/** Whether the keyboard is a Mac's, where Cmd stands in for Ctrl. */
export function isMac(platform: string = globalThis.navigator?.platform ?? ""): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** A key as the help dialog shows it on this platform ("Cmd+Z" on a Mac). */
export function keyText(key: string, mac: boolean): string {
  return mac ? key.replace("Ctrl+", "Cmd+") : key;
}
