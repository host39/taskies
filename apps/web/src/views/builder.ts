// The visual filter builder as data: rows of field, condition and value, joined by "and" or
// "or", with groups one level deep. It converts to and from the domain's filter tree, so the
// query text always comes from `printFilter` and is read by `parseFilter`; the builder never
// parses or prints query text itself.

import type { DateRef, Filter } from "@taskies/wasm";

export type Join = "and" | "or";

export type Field =
  | "due"
  | "priority"
  | "project"
  | "section"
  | "label"
  | "created"
  | "modified"
  | "status"
  | "task"
  | "search"
  | "all";

/** What a condition's value is: nothing, free text, a date, a day count, or a name. */
export type ValueKind =
  | "none"
  | "text"
  | "date"
  | "days"
  | "priority"
  | "project"
  | "section"
  | "label";

export type Condition = { op: string; label: string; value: ValueKind };

export type FieldInfo = { field: Field; label: string; conditions: Condition[] };

/** One row: a field, a condition on it, the value it needs, and NOT. */
export type Rule = {
  kind: "rule";
  field: Field;
  op: string;
  value: string;
  negate: boolean;
};

/** Rules in brackets, with their own join and NOT. */
export type RuleGroup = { kind: "group"; join: Join; negate: boolean; rules: Rule[] };

export type Item = Rule | RuleGroup;

/** One comma-separated query: its rows and how they join. */
export type Query = { join: Join; items: Item[] };

const DATE_CONDITIONS: Condition[] = [
  { op: "before", label: "before", value: "date" },
  { op: "after", label: "after", value: "date" },
];

export const FIELDS: readonly FieldInfo[] = [
  {
    field: "due",
    label: "Due date",
    conditions: [
      { op: "today", label: "is today", value: "none" },
      { op: "tomorrow", label: "is tomorrow", value: "none" },
      { op: "yesterday", label: "is yesterday", value: "none" },
      { op: "overdue", label: "is overdue", value: "none" },
      { op: "thisWeek", label: "is this week", value: "none" },
      { op: "nextWeek", label: "is next week", value: "none" },
      { op: "thisMonth", label: "is this month", value: "none" },
      { op: "nextDays", label: "is in the next", value: "days" },
      { op: "on", label: "is on", value: "date" },
      { op: "before", label: "is before", value: "date" },
      { op: "after", label: "is after", value: "date" },
      { op: "noDate", label: "is not set", value: "none" },
      { op: "hasDate", label: "is set", value: "none" },
    ],
  },
  {
    field: "priority",
    label: "Priority",
    conditions: [{ op: "is", label: "is", value: "priority" }],
  },
  {
    field: "project",
    label: "Project",
    conditions: [
      { op: "is", label: "is", value: "project" },
      { op: "within", label: "is or is inside", value: "project" },
    ],
  },
  {
    field: "section",
    label: "Section",
    conditions: [{ op: "is", label: "is", value: "section" }],
  },
  {
    field: "label",
    label: "Label",
    conditions: [
      { op: "is", label: "is", value: "label" },
      { op: "any", label: "is any label", value: "none" },
      { op: "none", label: "is not set", value: "none" },
    ],
  },
  { field: "created", label: "Created", conditions: DATE_CONDITIONS },
  { field: "modified", label: "Changed", conditions: DATE_CONDITIONS },
  {
    field: "status",
    label: "Status",
    conditions: [
      { op: "open", label: "is open", value: "none" },
      { op: "completed", label: "is completed", value: "none" },
    ],
  },
  {
    field: "task",
    label: "Task",
    conditions: [
      { op: "subtask", label: "is a subtask", value: "none" },
      { op: "parent", label: "has subtasks", value: "none" },
      { op: "notes", label: "has notes", value: "none" },
      { op: "recurring", label: "repeats", value: "none" },
    ],
  },
  {
    field: "search",
    label: "Text",
    conditions: [{ op: "contains", label: "contains", value: "text" }],
  },
  {
    field: "all",
    label: "All tasks",
    conditions: [{ op: "all", label: "", value: "none" }],
  },
];

export function fieldInfo(field: Field): FieldInfo {
  return FIELDS.find((item) => item.field === field) ?? (FIELDS[0] as FieldInfo);
}

export function condition(field: Field, op: string): Condition {
  const info = fieldInfo(field);
  return info.conditions.find((item) => item.op === op) ?? (info.conditions[0] as Condition);
}

/** A new row: due today. */
export function newRule(field: Field = "due"): Rule {
  const first = fieldInfo(field).conditions[0] as Condition;
  return { kind: "rule", field, op: first.op, value: defaultValue(first.value), negate: false };
}

export function newGroup(): RuleGroup {
  return { kind: "group", join: "or", negate: false, rules: [newRule(), newRule()] };
}

function defaultValue(kind: ValueKind): string {
  if (kind === "priority") return "1";
  if (kind === "days") return "7";
  if (kind === "date") return "today";
  return "";
}

/** Changes a row's field or condition, keeping the value when it still fits. */
export function retarget(rule: Rule, field: Field, op?: string): Rule {
  const before = condition(rule.field, rule.op);
  const after = condition(field, op ?? fieldInfo(field).conditions[0]?.op ?? "");
  const value = before.value === after.value ? rule.value : defaultValue(after.value);
  return { ...rule, field, op: after.op, value };
}

/** A date as the builder shows it: "today", "+3 days", "2026-12-24". */
export function dateText(date: DateRef): string {
  if (date.kind === "date") return date.date;
  if (date.days === 0) return "today";
  if (date.days === 1) return "tomorrow";
  if (date.days === -1) return "yesterday";
  return `${date.days > 0 ? "+" : ""}${date.days} days`;
}

/** Reads a builder date: `today`, `tomorrow`, `yesterday`, `+N days`, `-N days`, `YYYY-MM-DD`. */
export function parseDate(text: string): DateRef | null {
  const value = text.trim().toLowerCase();
  if (value === "today") return { kind: "relative", days: 0 };
  if (value === "tomorrow") return { kind: "relative", days: 1 };
  if (value === "yesterday") return { kind: "relative", days: -1 };
  const relative = /^([+-]?)\s*(\d{1,5})(\s*days?)?$/.exec(value);
  if (relative) {
    const days = Number(relative[2]) * (relative[1] === "-" ? -1 : 1);
    return Math.abs(days) <= 10000 ? { kind: "relative", days } : null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { kind: "date", date: value };
  return null;
}

/** Why a row cannot be saved yet, or `null` when it is complete. */
export function ruleError(rule: Rule): string | null {
  const kind = condition(rule.field, rule.op).value;
  const value = rule.value.trim();
  if (kind === "none") return null;
  if (kind === "date")
    return parseDate(value) ? null : "Enter a date, like today, +3 days or 2026-12-24";
  if (kind === "days") {
    const days = Number(value);
    return Number.isInteger(days) && days >= 0 && days <= 10000 && value !== ""
      ? null
      : "Enter a number of days";
  }
  if (kind === "priority") return /^[1-4]$/.test(value) ? null : "Pick a priority";
  return value ? null : "Enter a value";
}

/** Every unfinished row's message, in order. */
export function errors(queries: Query[]): string[] {
  return queries
    .flatMap((query) =>
      query.items.flatMap((item) => (item.kind === "rule" ? [item] : item.rules)).map(ruleError)
    )
    .filter((error): error is string => error !== null);
}

function dated(
  kind:
    | "due"
    | "dueBefore"
    | "dueAfter"
    | "createdBefore"
    | "createdAfter"
    | "modifiedBefore"
    | "modifiedAfter",
  value: string
): Filter {
  return { kind, date: parseDate(value) ?? { kind: "relative", days: 0 } };
}

function dueLeaf(op: string, value: string): Filter {
  if (op === "nextDays") return { kind: "nextDays", days: Number(value) || 0 };
  if (op === "on") return dated("due", value);
  if (op === "before") return dated("dueBefore", value);
  if (op === "after") return dated("dueAfter", value);
  return { kind: op } as Filter;
}

function labelLeaf(op: string, value: string): Filter {
  if (op === "any") return { kind: "hasLabels" };
  if (op === "none") return { kind: "noLabels" };
  return { kind: "label", name: value };
}

const TASK_KINDS: Record<string, Filter> = {
  subtask: { kind: "subtask" },
  parent: { kind: "parent" },
  notes: { kind: "hasNotes" },
  recurring: { kind: "recurring" },
};

/** The filter of one row, without NOT, by field. */
const LEAVES: Record<Field, (op: string, value: string) => Filter> = {
  due: dueLeaf,
  priority: (_, value) => ({ kind: "priority", level: Number(value) || 4 }),
  project: (op, value) => ({ kind: "project", name: value, subprojects: op === "within" }),
  section: (_, value) => ({ kind: "section", name: value }),
  label: labelLeaf,
  created: (op, value) => dated(op === "after" ? "createdAfter" : "createdBefore", value),
  modified: (op, value) => dated(op === "after" ? "modifiedAfter" : "modifiedBefore", value),
  status: (op) => ({ kind: op === "completed" ? "completed" : "open" }),
  task: (op) => TASK_KINDS[op] ?? { kind: "subtask" },
  search: (_, value) => ({ kind: "search", text: value }),
  all: () => ({ kind: "all" }),
};

function leaf(rule: Rule): Filter {
  return LEAVES[rule.field](rule.op, rule.value.trim());
}

function negated(filter: Filter, negate: boolean): Filter {
  if (!negate) return filter;
  return filter.kind === "not" ? filter.filter : { kind: "not", filter };
}

function ruleFilter(rule: Rule): Filter {
  return negated(leaf(rule), rule.negate);
}

function itemFilter(item: Item): Filter {
  if (item.kind === "rule") return ruleFilter(item);
  const inner: Filter =
    item.rules.length === 1
      ? ruleFilter(item.rules[0] as Rule)
      : item.rules.length === 0
        ? { kind: "all" }
        : { kind: item.join, filters: item.rules.map(ruleFilter) };
  return negated(inner, item.negate);
}

/** The filter tree of the builder: one filter per query. */
export function toFilters(queries: Query[]): Filter[] {
  return queries.map((query) => {
    if (query.items.length === 0) return { kind: "all" };
    if (query.items.length === 1) return itemFilter(query.items[0] as Item);
    return { kind: query.join, filters: query.items.map(itemFilter) };
  });
}

function rule(field: Field, op: string, value = ""): Rule {
  return { kind: "rule", field, op, value, negate: false };
}

/** The row of a single condition, or `null` for `and`, `or` and `not`. */
function toRule(filter: Filter): Rule | null {
  switch (filter.kind) {
    case "today":
    case "tomorrow":
    case "yesterday":
    case "overdue":
    case "thisWeek":
    case "nextWeek":
    case "thisMonth":
    case "noDate":
    case "hasDate":
      return rule("due", filter.kind);
    case "nextDays":
      return rule("due", "nextDays", String(filter.days));
    case "due":
      return rule("due", "on", dateText(filter.date));
    case "dueBefore":
      return rule("due", "before", dateText(filter.date));
    case "dueAfter":
      return rule("due", "after", dateText(filter.date));
    case "createdBefore":
      return rule("created", "before", dateText(filter.date));
    case "createdAfter":
      return rule("created", "after", dateText(filter.date));
    case "modifiedBefore":
      return rule("modified", "before", dateText(filter.date));
    case "modifiedAfter":
      return rule("modified", "after", dateText(filter.date));
    case "priority":
      return rule("priority", "is", String(filter.level));
    case "project":
      return rule("project", filter.subprojects ? "within" : "is", filter.name);
    case "section":
      return rule("section", "is", filter.name);
    case "label":
      return rule("label", "is", filter.name);
    case "hasLabels":
      return rule("label", "any");
    case "noLabels":
      return rule("label", "none");
    case "completed":
    case "open":
      return rule("status", filter.kind);
    case "subtask":
    case "parent":
    case "recurring":
      return rule("task", filter.kind);
    case "hasNotes":
      return rule("task", "notes");
    case "search":
      return rule("search", "contains", filter.text);
    case "all":
      return rule("all", "all");
    default:
      return null;
  }
}

/** A row, possibly under one NOT. */
function toNegatedRule(filter: Filter): Rule | null {
  if (filter.kind === "not") {
    const inner = toRule(filter.filter);
    return inner ? { ...inner, negate: true } : null;
  }
  return toRule(filter);
}

function toItem(filter: Filter): Item | null {
  const negate = filter.kind === "not";
  const inner = filter.kind === "not" ? filter.filter : filter;
  if (inner.kind === "and" || inner.kind === "or") {
    const rules = inner.filters.map(toNegatedRule);
    if (rules.some((item) => item === null)) return null;
    return { kind: "group", join: inner.kind, negate, rules: rules as Rule[] };
  }
  return toNegatedRule(filter);
}

/**
 * The builder for a parsed query, or `null` when it nests deeper than the builder shows
 * (a group inside a group).
 */
export function toBuilder(filters: Filter[]): Query[] | null {
  const queries: Query[] = [];
  for (const filter of filters) {
    if (filter.kind === "and" || filter.kind === "or") {
      const items = filter.filters.map(toItem);
      if (items.some((item) => item === null)) return null;
      queries.push({ join: filter.kind, items: items as Item[] });
      continue;
    }
    const item = toItem(filter);
    if (!item) return null;
    queries.push({ join: "and", items: [item] });
  }
  return queries;
}
