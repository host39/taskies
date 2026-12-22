// The keyboard shortcuts: one list that both binds the keys (`components/Shell/useShortcuts`)
// and draws the help dialog (`components/Shortcuts/ShortcutsDialog`). Pure functions, so tests
// check every rule without a browser.

/** The keys after `v`: the list, board or calendar of a page, and Upcoming's own views. */
export type ViewKey = "list" | "board" | "calendar" | "week" | "month" | "year";

export type Action =
  | "quickAdd"
  | "help"
  | "inbox"
  | "today"
  | "upcoming"
  | "filters"
  | "settings"
  | "undo"
  | "sidebar"
  | "search"
  | "ask"
  | "nextTask"
  | "previousTask"
  | `view:${ViewKey}`;

export type Shortcut = {
  /** The keys as the help dialog shows them, pressed in order ("g", "i"). */
  keys: string[];
  label: string;
  /** The keys are choices ("J" or "K"), not a sequence. */
  either?: boolean;
};

/** The help dialog's groups, in its reading order. */
export const SHORTCUTS: readonly { title: string; shortcuts: readonly Shortcut[] }[] = [
  {
    title: "General",
    shortcuts: [
      { keys: ["Ctrl+K"], label: "Search" },
      { keys: ["Ctrl+J"], label: "Ask AI" },
      { keys: ["Q"], label: "Quick Add" },
      { keys: ["Ctrl+Z"], label: "Undo" },
      { keys: ["Ctrl+\\"], label: "Show or Hide Sidebar" },
      { keys: ["?"], label: "Keyboard Shortcuts" },
      { keys: ["Esc"], label: "Close Dialog or Panel" },
    ],
  },
  {
    title: "Go To",
    shortcuts: [
      { keys: ["G", "I"], label: "Inbox" },
      { keys: ["G", "T"], label: "Today" },
      { keys: ["G", "U"], label: "Upcoming" },
      { keys: ["G", "F"], label: "Filters and Labels" },
      { keys: ["G", "S"], label: "Settings" },
    ],
  },
  {
    title: "Task",
    shortcuts: [
      { keys: ["J", "K"], label: "Next or Previous Task", either: true },
      { keys: ["Enter"], label: "Open Details" },
      { keys: ["E"], label: "Complete" },
      { keys: ["T"], label: "Set Date" },
      { keys: ["1", "2", "3", "4"], label: "Priority 1 to 4", either: true },
      { keys: ["L"], label: "Labels" },
      { keys: ["M"], label: "Move to Project" },
      { keys: ["S"], label: "Start or Stop Timer" },
      { keys: ["Delete"], label: "Delete" },
      { keys: ["Ctrl+]"], label: "Make Subtask of Task Above" },
      { keys: ["Ctrl+["], label: "Move Out of Parent" },
      { keys: ["Space"], label: "Pick Up or Drop Row" },
      { keys: ["Ctrl+←", "Ctrl+→"], label: "Move Board Card", either: true },
    ],
  },
  {
    title: "View",
    shortcuts: [
      { keys: ["V", "L"], label: "List" },
      { keys: ["V", "B"], label: "Board" },
      { keys: ["V", "C"], label: "Calendar" },
      { keys: ["V", "W"], label: "Week" },
      { keys: ["V", "M"], label: "Month" },
      { keys: ["V", "Y"], label: "Year" },
      { keys: ["N", "P"], label: "Next or Previous Period", either: true },
      { keys: ["."], label: "Back to Today" },
      { keys: ["Arrows"], label: "Move Between Days" },
    ],
  },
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

/** The keys that start a sequence, with what each second key does. */
const SEQUENCES: Record<string, Record<string, Action>> = {
  g: { i: "inbox", t: "today", u: "upcoming", f: "filters", s: "settings" },
  v: {
    l: "view:list",
    b: "view:board",
    c: "view:calendar",
    w: "view:week",
    m: "view:month",
    y: "view:year",
  },
};

/** Keys that act on their own, by `KeyboardEvent.key` (letters in lower case). */
const SINGLE: Record<string, Action> = {
  q: "quickAdd",
  "?": "help",
  "/": "search",
  j: "nextTask",
  k: "previousTask",
};

/** Keys with Ctrl (Cmd on a Mac). `k` and `j` also work while typing. */
const CONTROL: Record<string, Action> = {
  z: "undo",
  "\\": "sidebar",
  k: "search",
  j: "ask",
};
const WHILE_TYPING: ReadonlySet<Action> = new Set(["search", "ask"]);

/** The result of a key press: the action it names, and the sequence it starts (`g`, `v`). */
export type Match = { action: Action | null; pending: string | null };

/**
 * What `press` does. `pending` is the `g` or `v` pressed just before that still waits for its
 * second key. Nothing fires while typing (search and Ask AI excepted), while an input method
 * composes, or once something else took the key.
 */
export function match(press: KeyPress, pending: string | null, typing: boolean): Match {
  const none = { action: null, pending: null };
  if (press.defaultPrevented || press.isComposing) return none;
  const key = press.key.toLowerCase();
  if ((press.ctrlKey || press.metaKey) && !press.altKey) {
    const action = CONTROL[key] ?? null;
    return action && typing && !WHILE_TYPING.has(action) ? none : { action, pending: null };
  }
  if (typing || press.ctrlKey || press.metaKey || press.altKey) return none;
  if (pending) return { action: SEQUENCES[pending]?.[key] ?? null, pending: null };
  if (SEQUENCES[key]) return { action: null, pending: key };
  return { action: SINGLE[key] ?? null, pending: null };
}

/** What a key does to the focused task row or board card. */
export type TaskKey =
  "complete" | "date" | "labels" | "move" | "timer" | "delete" | { priority: 1 | 2 | 3 | 4 };

const TASK_KEYS: Record<string, TaskKey> = {
  e: "complete",
  t: "date",
  l: "labels",
  m: "move",
  s: "timer",
  delete: "delete",
  1: { priority: 1 },
  2: { priority: 2 },
  3: { priority: 3 },
  4: { priority: 4 },
};

/** The task action of a key press, or `null`. */
export function taskKey(press: KeyPress): TaskKey | null {
  if (press.defaultPrevented || press.isComposing) return null;
  if (press.ctrlKey || press.metaKey || press.altKey) return null;
  return TASK_KEYS[press.key.toLowerCase()] ?? null;
}

/** Whether the keyboard is a Mac's, where Cmd stands in for Ctrl. */
export function isMac(platform: string = globalThis.navigator?.platform ?? ""): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** A key as the help dialog shows it on this platform ("Cmd+Z" on a Mac). */
export function keyText(key: string, mac: boolean): string {
  return mac ? key.replace("Ctrl+", "Cmd+") : key;
}
