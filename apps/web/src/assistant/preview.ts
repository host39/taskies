// What a change of the helper does, for the person who approves it. It is read from the records
// before and after the change, never from what a tool says about it.

import {
  type Attachment,
  type Due,
  describeRecurrence,
  type Label,
  type Project,
  type SavedFilter,
  type Section,
  type Task,
  type TimeEntry,
} from "@taskies/wasm";
import type { Scope } from "@web/assistant/access";
import { same } from "@web/store/json";
import { type Change, KINDS, type Kind, type Snapshot } from "@web/store/types";
import { projectAccounts } from "@web/sync/outbox";
import { projectShare } from "@web/sync/shares";
import { colorLabel } from "@web/views/colors";
import { localDate, localTime, shortDate, shortTime } from "@web/views/dates";
import { describeMode, describeReminder } from "@web/views/defaults";
import { estimateLabel, spentLabel } from "@web/views/time";

/** A field that differs, in words. A side without a value has none. */
export type FieldChange = { name: string; before?: string; after?: string };

/** A record that the change adds, changes or deletes. */
export type RecordChange = {
  id: string;
  kind: Kind;
  action: "add" | "change" | "delete";
  name: string;
  /** Its account and list. */
  place: string;
  fields: FieldChange[];
};

/** The records on one side of the change, for the names of what a field points to. */
type Side = { snapshot: Snapshot; scope: Scope };

/** A field's name, its value in words (empty for none), and what no value means, if anything. */
type Field<Value, Row> = [
  name: string,
  words: (value: Value, side: Side, row: Row) => string,
  none?: string,
];

/** Every field, so that the compiler asks for the words of a new one. `null` is bookkeeping. */
type Fields<Row> = { [Key in keyof Required<Row>]: Field<NonNullable<Row[Key]>, Row> | null };

type Row = Record<string, unknown>;

const text = (value: string) => value;
const json = (value: unknown) => JSON.stringify(value);
const yes = (value: boolean) => (value ? "Yes" : "");
const color = (value: string) => (value ? colorLabel(value) : "");
const task = (id: string, { snapshot }: Side) => titleOf(snapshot, id);
const project = (id: string, side: Side) => listOf(side, id) ?? id;

const COMMON = { id: null, createdAt: null, updatedAt: null } as const;

const TASK: Fields<Task> = {
  ...COMMON,
  title: ["Name", text],
  notes: ["Description", text],
  projectId: ["Project", project],
  sectionId: ["Section", (id, { snapshot }) => named(snapshot.sections, id)],
  parentId: ["Parent Task", task],
  start: ["Start Date", day],
  due: ["Due Date", day],
  recurrence: ["Repeat", (value, _, { due }) => describeRecurrence(value, due)],
  priority: ["Priority", (value) => (value === 4 ? "" : String(value))],
  labels: ["Labels", (ids, side) => ids.map((id) => named(side.snapshot.labels, id)).join(", ")],
  reminders: ["Reminders", (reminders) => reminders.map(describeReminder).join(", ")],
  reminderMode: ["Ring", describeMode, "Once"],
  estimateMinutes: ["Estimate", estimateLabel],
  completedAt: ["Completed", moment],
  order: ["Position", String],
  sourceId: ["Source", text],
  links: ["Links", json],
};

const PROJECT: Fields<Project> = {
  ...COMMON,
  name: ["Name", text],
  account: ["Account", (id, { scope }) => named(scope.accounts, id)],
  parentId: ["Parent Project", project],
  color: ["Color", color, "Default"],
  inbox: ["Inbox", yes, "No"],
  defaults: ["Task Defaults", json],
  order: ["Position", String],
  sourceId: ["Source", text],
  links: ["Links", json],
};

const SECTION: Fields<Section> = {
  ...COMMON,
  name: ["Name", text],
  projectId: ["Project", project],
  order: ["Position", String],
  sourceId: ["Source", text],
};

const LABEL: Fields<Label> = {
  ...COMMON,
  name: ["Name", text],
  color: ["Color", color, "Default"],
  order: ["Position", String],
  links: ["Links", json],
};

const FILTER: Fields<SavedFilter> = {
  ...COMMON,
  name: ["Name", text],
  query: ["Query", text],
  color: ["Color", color, "Default"],
  favorite: ["Favorite", yes, "No"],
  options: ["View Options", json],
  order: ["Position", String],
};

const TIME_ENTRY: Fields<TimeEntry> = {
  ...COMMON,
  taskId: ["Task", task],
  startedAt: ["Start", moment],
  endedAt: ["End", moment],
  pausedAt: ["Paused", moment],
  pausedMs: ["Time Paused", (value) => (value ? spentLabel(value) : "")],
  note: ["Note", text],
};

const ATTACHMENT: Fields<Attachment> = {
  ...COMMON,
  name: ["Name", text],
  taskId: ["Task", task],
  mimeType: ["Type", text],
  size: ["Size", String],
  sha256: ["Checksum", text],
};

const FIELDS: { [K in Kind]?: Fields<Snapshot[K][number]> } = {
  tasks: TASK,
  projects: PROJECT,
  sections: SECTION,
  labels: LABEL,
  filters: FILTER,
  timeEntries: TIME_ENTRY,
  attachments: ATTACHMENT,
};

/** A new record has its name in the heading, comes last and starts with the usual view. */
const PLAIN = ["name", "title", "order", "options"];

/** Every record of `change`, each with the fields that differ. */
export function preview(
  before: Snapshot,
  after: Snapshot,
  change: Change,
  scope: Scope
): RecordChange[] {
  const old = { snapshot: before, scope };
  const next = { snapshot: after, scope };
  return KINDS.flatMap((kind) => {
    const { put = [], delete: gone = [] } = change[kind] ?? {};
    const ids = new Set([...gone, ...put.map((row) => row.id)]);
    const was = new Map(before[kind].map((row) => [row.id, row]));
    const is = new Map(after[kind].map((row) => [row.id, row]));
    return [...ids].flatMap((id) => read(kind, was.get(id), is.get(id), old, next) ?? []);
  });
}

type Stored = Snapshot[Kind][number];

function read(
  kind: Kind,
  was: Stored | undefined,
  is: Stored | undefined,
  old: Side,
  next: Side
): RecordChange | undefined {
  const row = was ?? is;
  if (!row) return;
  const side = was ? old : next;
  const record = { id: row.id, kind, name: nameOf(side, row), place: placeOf(side, kind, row) };
  if (!is) return { ...record, action: "delete", fields: [] };
  const fields = compare(kind, was, is, old, next);
  if (was && (kind === "attachments" || kind === "timeEntries")) {
    const destination = placeOf(next, kind, is);
    if (record.place !== destination) {
      fields.unshift({ name: "List", before: record.place, after: destination });
    }
  }
  return { ...record, action: was ? "change" : "add", fields };
}

function compare(
  kind: Kind,
  was: Stored | undefined,
  is: Stored,
  old: Side,
  next: Side
): FieldChange[] {
  const [left, right] = [{ ...was } as Row, { ...is } as Row];
  const table = (FIELDS[kind] ?? {}) as Partial<Fields<Row>>;
  const keys = new Set([...Object.keys(table), ...Object.keys(left), ...Object.keys(right)]);
  const differs = (key: string) =>
    table[key] !== null &&
    (was || !PLAIN.includes(key)) &&
    !same(left[key] ?? null, right[key] ?? null);
  return [...keys].filter(differs).flatMap((key) => {
    const [name, words, none] = table[key] ?? [key, json];
    const say = (row: Row, side: Side) => (row[key] == null ? "" : words(row[key], side, row));
    const [before, after] = [say(left, old), say(right, next)];
    return before || after ? [{ name, before: before || none, after: after || none }] : [];
  });
}

function nameOf({ snapshot }: Side, row: Stored): string {
  if ("title" in row) return row.title;
  if ("startedAt" in row) return `${titleOf(snapshot, row.taskId)}, ${moment(row.startedAt)}`;
  return "name" in row ? row.name : row.id;
}

function titleOf(snapshot: Snapshot, id: string): string {
  return snapshot.tasks.find((row) => row.id === id)?.title ?? id;
}

function named(rows: { id: string; name: string }[], id: string): string {
  return rows.find((row) => row.id === id)?.name ?? id;
}

function day({ date, time }: Due): string {
  return time ? `${shortDate(date)} ${clock(time)}` : shortDate(date);
}

function moment(at: number): string {
  const date = new Date(at);
  return `${shortDate(localDate(date))} ${clock(localTime(date))}`;
}

function clock(time: string): string {
  return time.endsWith(":00") ? shortTime(time) : time;
}

/** The account and list of a record, as the approval names it. */
export function placeOf(side: Side, kind: Kind, row: Stored): string {
  const { projectId, taskId } = row as { projectId?: string; taskId?: string };
  const list = taskId
    ? side.snapshot.tasks.find((item) => item.id === taskId)?.projectId
    : projectId;
  return listOf(side, kind === "projects" ? row.id : list) ?? "Labels and Filters";
}

function listOf({ snapshot, scope }: Side, id: string | undefined): string | undefined {
  const row = snapshot.projects.find((item) => item.id === id);
  if (!row) return;
  const account = projectAccounts(snapshot.projects).get(row.id);
  const owner = scope.accounts.find((item) => item.id === account)?.name ?? "Local";
  const role = projectShare(scope.accounts, row)?.role;
  return [owner, row.name, ...(role ? [`Shared (${role})`] : [])].join(" · ");
}
