// Display options of a list (sort, group, completed, nesting, density): the defaults of each
// view, what the menu offers, and the hint a manual list shows once it is sorted. Sorting and
// grouping themselves are the domain's `runFilter`.

import type { Filter, GroupBy, SortKey, ViewOptions } from "@taskies/wasm";

export const SORT_KEYS: readonly { key: SortKey; label: string }[] = [
  { key: "due", label: "Due date" },
  { key: "priority", label: "Priority" },
  { key: "title", label: "Name" },
  { key: "created", label: "Date added" },
  { key: "modified", label: "Date changed" },
  { key: "project", label: "Project" },
  { key: "spent", label: "Time spent" },
  { key: "estimate", label: "Estimate" },
  { key: "order", label: "Manual order" },
];

export const GROUPS: readonly { value: GroupBy; label: string }[] = [
  { value: "none", label: "None" },
  { value: "due", label: "Due date" },
  { value: "priority", label: "Priority" },
  { value: "project", label: "Project" },
  { value: "label", label: "Label" },
  { value: "section", label: "Section" },
];

/** The kind of a view id: `project:1` is `project`, `today` is `today`. */
export function viewKind(view: string): string {
  return view.split(":")[0] ?? view;
}

/** Lists where subtasks sit under their parents unless the user flattens them. */
const NESTED = new Set(["inbox", "project"]);

/** Lists that show where a task starts later (hide until). */
export const HIDES_LATER = new Set(["inbox", "project", "label"]);

/** The options a view starts with. */
export function defaultOptions(view: string): ViewOptions {
  const kind = viewKind(view);
  return {
    sort: kind === "completed" ? [{ key: "modified", descending: true }] : [],
    group: "none",
    showCompleted: false,
    flat: !NESTED.has(kind),
    compact: false,
  };
}

/** The stored options, or the view's defaults. */
export function resolveOptions(view: string, stored: ViewOptions | undefined): ViewOptions {
  return stored ?? defaultOptions(view);
}

export function sameOptions(a: ViewOptions, b: ViewOptions): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Whether a list keeps its own layout (manual order, sections, date headings). */
export function isManual(options: ViewOptions): boolean {
  return options.sort.length === 0 && options.group === "none";
}

function sortLabel(key: SortKey): string {
  return SORT_KEYS.find((item) => item.key === key)?.label.toLowerCase() ?? key;
}

/**
 * What a manual list says once it is sorted or grouped: "Sorted by due date, drag is off".
 * `null` while it is manual.
 */
export function sortHint(options: ViewOptions): string | null {
  if (isManual(options)) return null;
  const parts: string[] = [];
  const first = options.sort[0];
  if (first) parts.push(`Sorted by ${sortLabel(first.key)}`);
  if (options.group !== "none") {
    const group = GROUPS.find((item) => item.value === options.group)?.label.toLowerCase();
    parts.push(parts.length ? `grouped by ${group}` : `Grouped by ${group}`);
  }
  return `${parts.join(" and ")}, drag is off`;
}

/**
 * The filters with completed tasks included when `show` is set. A query that never names
 * `completed` leaves completed tasks out, so naming it with `open | completed` lets them in.
 */
export function withCompleted(filters: Filter[], show: boolean): Filter[] {
  if (!show) return filters;
  const either: Filter = { kind: "or", filters: [{ kind: "open" }, { kind: "completed" }] };
  return filters.map((filter) => ({ kind: "and", filters: [filter, either] }));
}
