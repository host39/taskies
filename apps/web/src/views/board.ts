// Boards (#16) as data: which column kinds a view offers, the stored board options with their
// defaults, where a dropped card lands, and the column next to a card for keyboard moves. The
// columns themselves and what a move does to a task are the domain's (`boardColumns`,
// `moveCard`, `boardPrefill`).

import {
  type BoardOptions,
  type Column,
  type Columns,
  type Context,
  type Move,
  orderBetween,
  type Section,
  type Task,
  type ViewOptions,
} from "@taskies/wasm";
import type { Defaults } from "@web/components/Shell/ui";
import { viewKind } from "@web/views/options";

export const COLUMN_KINDS: readonly { value: Columns; label: string }[] = [
  { value: "section", label: "Section" },
  { value: "priority", label: "Priority" },
  { value: "label", label: "Label" },
  { value: "due", label: "Due date" },
];

/** Views that can show a board. */
const BOARDS = new Set(["inbox", "project", "label", "filter"]);

/** Whether a view can be shown as a board. */
export function hasBoard(view: string): boolean {
  return BOARDS.has(viewKind(view));
}

/** The column kinds a view offers: sections only where the view is one project. */
export function columnKinds(view: string): Columns[] {
  const kind = viewKind(view);
  const all = COLUMN_KINDS.map((item) => item.value);
  return kind === "project" || kind === "inbox" ? all : all.filter((item) => item !== "section");
}

/** The board options, with defaults for options saved before boards existed. */
export function boardOptions(view: string, options: ViewOptions): BoardOptions {
  const kinds = columnKinds(view);
  const stored = options.board;
  const fallback: Columns = kinds.includes("section") ? "section" : "due";
  const columns = stored && kinds.includes(stored.columns) ? stored.columns : fallback;
  return { columns, collapsed: stored?.collapsed ?? [] };
}

/** Whether the view shows a board. */
export function isBoard(view: string, options: ViewOptions): boolean {
  return options.layout === "board" && hasBoard(view);
}

/** The collapsed keys with `key` flipped. */
export function toggleKey(collapsed: string[], key: string): string[] {
  return collapsed.includes(key) ? collapsed.filter((item) => item !== key) : [...collapsed, key];
}

/**
 * The position that puts `id` at `index` among the cards of `ids` (a column, in display order,
 * possibly holding `id` itself), for a column in manual order.
 */
export function cardOrder(
  ids: string[],
  id: string,
  index: number,
  tasks: Map<string, Task>
): number {
  const others = ids.filter((item) => item !== id);
  const before = others[index - 1];
  const after = others[index];
  return orderBetween(
    before ? tasks.get(before)?.order : undefined,
    after ? tasks.get(after)?.order : undefined
  );
}

/**
 * Where a card dropped on `over` lands in column `to`: before the card it is over, after it when
 * it moved down within its own column, or last when dropped on the column itself.
 */
export function dropIndex(
  column: Column,
  id: string,
  over: string | null,
  movedDown: boolean
): number {
  const others = column.ids.filter((item) => item !== id);
  if (over === null) return others.length;
  const at = others.indexOf(over);
  if (at < 0) return others.length;
  return movedDown ? at + 1 : at;
}

/** The key of the column `step` places away from `key` (-1 left, 1 right), or `null` at an edge. */
export function nextColumn(columns: Column[], key: string, step: -1 | 1): string | null {
  const at = columns.findIndex((column) => column.key === key);
  if (at < 0) return null;
  return columns[at + step]?.key ?? null;
}

/** The domain's context for a column, as the task editor's defaults. */
export function toDefaults(context: Context): Defaults {
  return {
    projectId: context.projectId ?? undefined,
    sectionId: context.sectionId ?? undefined,
    labels: context.labels?.length ? context.labels : undefined,
    date: context.date ?? undefined,
    priority: context.priority ?? undefined,
    undated: context.undated || undefined,
  };
}

/**
 * The order that moves section `id` one place left (-1) or right (1) among `sections` (one
 * project's), or `null` at an edge.
 */
export function shiftSection(sections: Section[], id: string, step: -1 | 1): number | null {
  const list = [...sections].sort((a, b) => a.order - b.order);
  const at = list.findIndex((section) => section.id === id);
  if (at < 0) return null;
  const others = list.filter((section) => section.id !== id);
  const index = at + step;
  if (index < 0 || index > others.length) return null;
  return orderBetween(others[index - 1]?.order, others[index]?.order);
}

/** Where a card was dropped: on another card, or on a column itself. */
export type Target = { type: "card"; id: string; column: string } | { type: "column"; key: string };

/**
 * The move a drop makes, or `null` for none. `card` is the dragged card and its column; `down`
 * is true when it moved down past the target within its own column. A board that is not in
 * manual order only moves cards between columns.
 */
export function dropMove(
  columns: Column[],
  card: { id: string; column: string },
  target: Target,
  down: boolean,
  manual: boolean,
  tasks: Map<string, Task>
): Move | null {
  const to = target.type === "card" ? target.column : target.key;
  const column = columns.find((item) => item.key === to);
  if (!column) return null;
  const over = target.type === "card" ? target.id : null;
  if (card.column === to && (!manual || over === card.id)) return null;
  const index = dropIndex(column, card.id, over, down);
  const order = manual ? cardOrder(column.ids, card.id, index, tasks) : undefined;
  return { id: card.id, from: card.column, to, order };
}
