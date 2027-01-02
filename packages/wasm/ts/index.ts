// Typed entry point to the Taskies domain compiled to WebAssembly. Call `loadDomain()` once
// before any other function (the web app does it at startup); every function after that is
// synchronous.

import type { Account } from "#generated/Account";
import type { AccountKind } from "#generated/AccountKind";
import type { Alarm } from "#generated/Alarm";
import type { AlarmReason } from "#generated/AlarmReason";
import type { Attachment } from "#generated/Attachment";
import type { BoardOptions } from "#generated/BoardOptions";
import type { CalendarDay } from "#generated/CalendarDay";
import type { CalendarEntry } from "#generated/CalendarEntry";
import type { CalendarOptions } from "#generated/CalendarOptions";
import type { Column } from "#generated/Column";
import type { Columns } from "#generated/Columns";
import type { Completion } from "#generated/Completion";
import type { Context } from "#generated/Context";
import type { DailySummary } from "#generated/DailySummary";
import type { DateRange } from "#generated/DateRange";
import type { DateRef } from "#generated/DateRef";
import type { DeletionKind } from "#generated/DeletionKind";
import type { Due } from "#generated/Due";
import type { DueDefault } from "#generated/DueDefault";
import type { EntryPatch } from "#generated/EntryPatch";
import type { Filter } from "#generated/Filter";
import type { FilterInput } from "#generated/FilterInput";
import type { Group } from "#generated/Group";
import type { GroupBy } from "#generated/GroupBy";
import type { HabitPlan } from "#generated/HabitPlan";
import type { HabitSchedule } from "#generated/HabitSchedule";
import type { Label } from "#generated/Label";
import type { Layers } from "#generated/Layers";
import type { Layout } from "#generated/Layout";
import type { Link } from "#generated/Link";
import type { LinkApp } from "#generated/LinkApp";
import type { ListData } from "#generated/ListData";
import type { Member } from "#generated/Member";
import type { Members } from "#generated/Members";
import type { Move } from "#generated/Move";
import type { NewAccount } from "#generated/NewAccount";
import type { NewAttachment } from "#generated/NewAttachment";
import type { NewEntry } from "#generated/NewEntry";
import type { NewLabel } from "#generated/NewLabel";
import type { NewProject } from "#generated/NewProject";
import type { NewSection } from "#generated/NewSection";
import type { NewTask } from "#generated/NewTask";
import type { Placement } from "#generated/Placement";
import type { PlannedDeletion } from "#generated/PlannedDeletion";
import type { Preset } from "#generated/Preset";
import type { Project } from "#generated/Project";
import type { ProjectPatch } from "#generated/ProjectPatch";
import type { QuickAdd } from "#generated/QuickAdd";
import type { QuietHours } from "#generated/QuietHours";
import type { QuietWindow } from "#generated/QuietWindow";
import type { RecordKind } from "#generated/RecordKind";
import type { Recurrence } from "#generated/Recurrence";
import type { Reminder } from "#generated/Reminder";
import type { ReminderMode } from "#generated/ReminderMode";
import type { ReminderOptions } from "#generated/ReminderOptions";
import type { RepeatDefault } from "#generated/RepeatDefault";
import type { Revival } from "#generated/Revival";
import type { Revived } from "#generated/Revived";
import type { SavedFilter } from "#generated/SavedFilter";
import type { Section } from "#generated/Section";
import type { Snooze } from "#generated/Snooze";
import type { SnoozeChoice } from "#generated/SnoozeChoice";
import type { SnoozeTarget } from "#generated/SnoozeTarget";
import type { Sort } from "#generated/Sort";
import type { SortKey } from "#generated/SortKey";
import type { Span } from "#generated/Span";
import type { StartDefault } from "#generated/StartDefault";
import type { SummarySchedule } from "#generated/SummarySchedule";
import type { Task } from "#generated/Task";
import type { TaskDefaults } from "#generated/TaskDefaults";
import type { TaskLink } from "#generated/TaskLink";
import type { TaskPatch } from "#generated/TaskPatch";
import type { TimeDefault } from "#generated/TimeDefault";
import type { TimeEntry } from "#generated/TimeEntry";
import type { TimeGroup } from "#generated/TimeGroup";
import type { TimePeriod } from "#generated/TimePeriod";
import type { TimeRow } from "#generated/TimeRow";
import type { TimeSummary } from "#generated/TimeSummary";
import type { TimeTotal } from "#generated/TimeTotal";
import type { Token } from "#generated/Token";
import type { TokenKind } from "#generated/TokenKind";
import type { Typed } from "#generated/Typed";
import type { ViewOptions } from "#generated/ViewOptions";
import type { Warning } from "#generated/Warning";
import type { WarningKind } from "#generated/WarningKind";
import init, * as wasm from "#pkg/taskies_wasm.js";

export type {
  Account,
  AccountKind,
  Alarm,
  AlarmReason,
  Attachment,
  BoardOptions,
  CalendarDay,
  CalendarEntry,
  CalendarOptions,
  Column,
  Columns,
  Completion,
  Context,
  DailySummary,
  DateRange,
  DateRef,
  Due,
  DueDefault,
  EntryPatch,
  Filter,
  FilterInput,
  Group,
  GroupBy,
  HabitPlan,
  HabitSchedule,
  Label,
  Layers,
  Layout,
  Link,
  LinkApp,
  ListData,
  Member,
  Members,
  Move,
  NewAccount,
  NewAttachment,
  NewEntry,
  NewLabel,
  NewProject,
  NewSection,
  NewTask,
  Placement,
  Preset,
  Project,
  ProjectPatch,
  QuickAdd,
  QuietHours,
  QuietWindow,
  RecordKind,
  Recurrence,
  Reminder,
  ReminderMode,
  ReminderOptions,
  RepeatDefault,
  Revival,
  Revived,
  SavedFilter,
  Section,
  Snooze,
  SnoozeChoice,
  SnoozeTarget,
  Sort,
  SortKey,
  Span,
  StartDefault,
  SummarySchedule,
  Task,
  TaskDefaults,
  TaskLink,
  TaskPatch,
  TimeDefault,
  TimeEntry,
  TimeGroup,
  TimePeriod,
  TimeRow,
  TimeSummary,
  TimeTotal,
  Token,
  TokenKind,
  Typed,
  ViewOptions,
  Warning,
  WarningKind,
};

/** What `loadDomain` accepts: nothing in the browser, or the module's bytes in tests. */
export type WasmSource = Parameters<typeof init>[0];

let loading: Promise<unknown> | undefined;

/**
 * Drops keys whose value is `undefined`. The bindings treat a present `undefined` as a value,
 * not as a missing field, so optional inputs must leave such keys out.
 */
function defined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}

export function loadDomain(source?: WasmSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

export function planHabit(
  schedules: HabitSchedule[],
  completed: string[],
  today: string
): HabitPlan | null {
  return wasm.planHabit(schedules, completed, today);
}

type FieldLimits = Readonly<{
  title: number;
  taskNotes: number;
  timeEntryNote: number;
  beforeDueMinutes: number;
  defaultDays: number;
  recurrenceNumber: number;
}>;

let limits: FieldLimits | undefined;

export function fieldLimits(): FieldLimits {
  limits ??= Object.freeze(wasm.fieldLimits() as FieldLimits);
  return limits;
}

export function syncPushBodyLimit(): number {
  return wasm.syncPushBodyLimit();
}

export function syncRecordDataLimit(): number {
  return wasm.syncRecordDataLimit();
}

export function deviceSettingsFields(): readonly string[] {
  return wasm.deviceSettingsFields() as readonly string[];
}

export function createTask(input: NewTask, id: string, now: number): Task {
  return wasm.createTask(defined(input), id, now);
}

export function updateTask(task: Task, patch: TaskPatch, now: number): Task {
  return wasm.updateTask(task, defined(patch), now);
}

export function completeTask(task: Task, now: number): Task {
  return wasm.completeTask(task, now);
}

export function reopenTask(task: Task, now: number): Task {
  return wasm.reopenTask(task, now);
}

export function createProject(input: NewProject, id: string, now: number): Project {
  return wasm.createProject(defined(input), id, now);
}

export function copyList(
  source: ListData,
  projectId: string,
  account: string,
  sectionIds: string[],
  taskIds: string[]
): ListData {
  return wasm.copyList(source, projectId, account, sectionIds, taskIds);
}

export function mergeList(
  source: ListData,
  destination: ListData,
  sectionIds: string[],
  taskIds: string[]
): ListData {
  return wasm.mergeList(source, destination, sectionIds, taskIds);
}

export function createInbox(id: string, now: number): Project {
  return wasm.createInbox(id, now);
}

export function renameProject(project: Project, name: string, now: number): Project {
  return wasm.renameProject(project, name, now);
}

/** A built-in date view (#12 adds saved filters on top). */
export type DateView = { kind: "today" } | { kind: "upcoming"; days: number } | { kind: "overdue" };

/** Ids of the tasks in `view`, in input order. `today` is the local date, `YYYY-MM-DD`. */
export function selectView(tasks: Task[], view: DateView, today: string): string[] {
  return wasm.selectView(tasks, view, today);
}

export function updateProject(project: Project, patch: ProjectPatch, now: number): Project {
  return wasm.updateProject(project, defined(patch), now);
}

/** Throws if putting project `id` inside `parentId` would create a cycle. */
export function checkProjectParent(projects: Project[], id: string, parentId: string): void {
  wasm.checkProjectParent(projects, id, parentId);
}

type DeletionRows = Partial<{
  projects: Project[];
  sections: Section[];
  tasks: Task[];
  timeEntries: TimeEntry[];
  attachments: Attachment[];
  labels: Label[];
  filters: SavedFilter[];
}>;

export function planDelete(
  rows: DeletionRows,
  kind: DeletionKind,
  id: string,
  now = 0
): PlannedDeletion {
  return wasm.planDelete(rows, kind, id, now);
}

/** Ids of the projects inside `id`, at every level. */
export function subprojects(projects: Project[], id: string): string[] {
  return wasm.subprojects(projects, id);
}

export function createLabel(input: NewLabel, id: string, now: number): Label {
  return wasm.createLabel(defined(input), id, now);
}

export function renameLabel(label: Label, name: string, now: number): Label {
  return wasm.renameLabel(label, name, now);
}

export function recolorLabel(label: Label, color: string, now: number): Label {
  return wasm.recolorLabel(label, color, now);
}

export function createSection(input: NewSection, id: string, now: number): Section {
  return wasm.createSection(defined(input), id, now);
}

export function renameSection(section: Section, name: string, now: number): Section {
  return wasm.renameSection(section, name, now);
}

export type RelativeTaskPlacement = { beside: string; after: boolean };
export type TaskPlacement = Placement | RelativeTaskPlacement;

/** Moves a task with its subtasks. Returns every changed task. */
export function placeTask(tasks: Task[], id: string, target: TaskPlacement, now: number): Task[] {
  return "beside" in target
    ? wasm.placeTaskNear(tasks, id, target.beside, target.after, now)
    : wasm.placeTask(tasks, id, defined(target), now);
}

/**
 * Ids of the open subtasks, at every level, that keep a task from being completed. Open recurring
 * subtasks do not count: they only move to their next date.
 */
export function blockers(tasks: Task[], id: string): string[] {
  return wasm.blockers(tasks, id);
}

/**
 * Completes a task, and throws while it has open subtasks that do not repeat (see `blockers`). A
 * recurring task is not completed: it moves to its next date and stays open, and `rescheduled`
 * holds that date. `local` is the user's wall clock, `YYYY-MM-DDTHH:MM:SS`.
 */
export function completeTree(tasks: Task[], id: string, now: number, local: string): Completion {
  return wasm.completeTree(tasks, id, now, local);
}

/**
 * "Complete all": completes a task with its open subtasks, never blocked by them. A recurring task
 * moves to its next date instead, its subtasks open again, and `rescheduled` holds that date.
 */
export function completeAll(tasks: Task[], id: string, now: number, local: string): Completion {
  return wasm.completeAll(tasks, id, now, local);
}

/** Removes a recurring task's recurrence and completes it; open subtasks block it, as above. */
export function completeForever(tasks: Task[], id: string, now: number, local: string): Completion {
  return wasm.completeForever(tasks, id, now, local);
}

/**
 * Sets how a task repeats, or removes it with `null`. A task without a due date becomes due
 * `today` (`YYYY-MM-DD`). Throws for a rule the domain cannot repeat by.
 */
export function setRecurrence(
  task: Task,
  recurrence: Recurrence | null,
  today: string,
  now: number
): Task {
  return wasm.setRecurrence(task, recurrence, today, now);
}

/** The next due date after a completion at `local`, or `null` when the series ends. */
export function nextOccurrence(due: Due, recurrence: Recurrence, local: string): Due | null {
  return wasm.nextOccurrence(due, recurrence, local) ?? null;
}

/** Local end of quiet hours, or null when reminders may ring. */
export function quietUntil(local: string, options: ReminderOptions = {}): string | null {
  return wasm.quietUntil(local, options) ?? null;
}

/** Full local quiet windows intersecting the given range, including the current window. */
export function quietWindows(
  after: string,
  until: string,
  options: ReminderOptions = {}
): QuietWindow[] {
  return wasm.quietWindows(after, until, options);
}

/** Work out which open tasks belong in the locally scheduled summary. */
export function planDailySummary(
  tasks: Task[],
  schedule: SummarySchedule,
  day: string,
  options: ReminderOptions = {}
): DailySummary | null {
  return wasm.planDailySummary(tasks, schedule, day, options) ?? null;
}

/**
 * The alarms that ring in `(after, until]`, local `YYYY-MM-DDTHH:MM:SS` times: one per task, its
 * latest, so a task whose alarms piled up while the app was closed rings once (`docs/reminders.md`).
 */
export function dueAlarms(
  tasks: Task[],
  snoozes: Snooze[],
  after: string,
  until: string,
  options: ReminderOptions = {}
): Alarm[] {
  return wasm.dueAlarms(tasks, snoozes, after, until, options);
}

/** The next local time any task rings after `after`, within `horizon` days, or `null`. */
export function nextAlarm(
  tasks: Task[],
  snoozes: Snooze[],
  after: string,
  horizon = 7,
  options: ReminderOptions = {}
): string | null {
  return wasm.nextAlarm(tasks, snoozes, after, horizon, options) ?? null;
}

/** Every alarm in `(after, until]`, in time order, at most `limit`: what a phone schedules ahead. */
export function upcomingAlarms(
  tasks: Task[],
  snoozes: Snooze[],
  after: string,
  until: string,
  options: ReminderOptions = {},
  limit = 50
): Alarm[] {
  return wasm.upcomingAlarms(tasks, snoozes, after, until, options, limit);
}

/** When each reminder first rings, local `YYYY-MM-DDTHH:MM:SS`, or `null` while its date is missing. */
export function firstRings(
  reminders: Reminder[],
  start: Due | null,
  due: Due | null,
  options: ReminderOptions = {}
): (string | null)[] {
  return wasm.firstRings(reminders, start, due, options);
}

/** Calculate the elapsed or local time of a snooze choice. */
export function planSnooze(
  choice: SnoozeChoice,
  localNow: string,
  reminderTime: string
): SnoozeTarget | null {
  return wasm.planSnooze(choice, localNow, reminderTime) ?? null;
}

/** A snooze of `minutes` from the local time `now`. */
export function snoozeTask(taskId: string, now: string, minutes: number): Snooze {
  return wasm.snoozeTask(taskId, now, minutes);
}

/** The recurrence in words ("Every 2 weeks on Mon, Thu"). */
export function describeRecurrence(recurrence: Recurrence, due: Due | null = null): string {
  return wasm.describeRecurrence(recurrence, due);
}

/** The options of the "Does not repeat" menu for a task due on `due`. */
export function recurrencePresets(due: Due): Preset[] {
  return wasm.recurrencePresets(due);
}

/** Dates (`YYYY-MM-DD`) from `from` through `to` on which the task falls due. */
export function occurrences(task: Task, from: string, to: string): string[] {
  return wasm.occurrences(task, from, to);
}

/** A calendar view: seven days, a six-week month grid, or a year. */
export type CalendarView = "week" | "month" | "year";

/**
 * The days `view` covers around `date` (`YYYY-MM-DD`). `weekStart` is the first day of the week,
 * 1 (Monday) to 7 (Sunday).
 */
export function calendarRange(view: CalendarView, date: string, weekStart = 1): DateRange {
  return wasm.calendarRange(view, date, weekStart);
}

/**
 * Each day from `from` through `to` (at most 400) with the tasks it shows: a recurring task on
 * every date it falls due, later dates marked `projected`. `today` is the local date.
 */
export function calendarDays(
  tasks: Task[],
  from: string,
  to: string,
  today: string,
  options: CalendarOptions = {}
): CalendarDay[] {
  return wasm.calendarDays(tasks, from, to, today, defined(options));
}

/** How many tasks each day from `from` through `to` shows, in order (the year view's heat map). */
export function calendarCounts(
  tasks: Task[],
  from: string,
  to: string,
  today: string,
  options: CalendarOptions = {}
): number[] {
  return Array.from(wasm.calendarCounts(tasks, from, to, today, defined(options)));
}

/**
 * Moves a task dropped on `date` in the calendar: its due date moves there, keeping its time, and
 * its start date moves by the same number of days.
 */
export function rescheduleTask(task: Task, date: string, now: number): Task {
  return wasm.rescheduleTask(task, date, now);
}

/** Reads a CalDAV RRULE (with or without `RRULE:`). */
export function parseRrule(text: string): Recurrence {
  return wasm.parseRrule(text);
}

/** The RRULE value to write to CalDAV. */
export function toRrule(recurrence: Recurrence): string {
  return wasm.toRrule(recurrence);
}

/** Reopens a task and its completed parents. Returns every changed task. */
export function reopenTree(tasks: Task[], id: string, now: number): Task[] {
  return wasm.reopenTree(tasks, id, now);
}

/** An order value between two neighbours (undefined is the start or end of the list). */
export function orderBetween(before?: number, after?: number): number {
  return wasm.orderBetween(before, after);
}

/** Everything a filter runs over. */
export interface FilterData {
  projects: Project[];
  sections: Section[];
  labels: Label[];
  tasks: Task[];
  /** For `spent over:`, `over estimate` and sorting by time spent. */
  timeEntries?: TimeEntry[];
}

/** The user's clock, and how to sort and group the matches. */
export interface FilterOptions {
  /** Local date, `YYYY-MM-DD`. */
  today: string;
  /** Local time, `HH:MM:SS`. */
  now: string;
  /** Offset from UTC in minutes (`new Date().getTimezoneOffset()` negated). */
  offsetMinutes: number;
  sort?: Sort[];
  group?: GroupBy;
  /** The current time in milliseconds, for running timers in `spent` filters and sorts. */
  instant?: number;
}

/** A filter query that does not parse. `start` and `end` are string indexes into the query. */
export class FilterSyntaxError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = "FilterSyntaxError";
    this.start = start;
    this.end = end;
  }
}

function isSyntaxError(value: unknown): value is { message: string; start: number; end: number } {
  if (typeof value !== "object" || value === null || value instanceof Error) {
    return false;
  }
  const { message, start, end } = value as Record<string, unknown>;
  return typeof message === "string" && typeof start === "number" && typeof end === "number";
}

/** Parses a query into one filter per comma-separated part. Throws `FilterSyntaxError`. */
export function parseFilter(query: string): Filter[] {
  try {
    return wasm.parseFilter(query);
  } catch (error) {
    if (isSyntaxError(error)) {
      throw new FilterSyntaxError(error.message, error.start, error.end);
    }
    throw error;
  }
}

/** Canonical query text for filters (`parseFilter(printFilter(f))` gives `f` back). */
export function printFilter(filters: Filter[]): string {
  return wasm.printFilter(filters);
}

/** Selects, sorts and groups the tasks: one list of groups per query. */
export function runFilter(filters: Filter[], data: FilterData, options: FilterOptions): Group[][] {
  return wasm.runFilter(filters, data, defined(options));
}

/** Project, section and label names in the filters that match nothing right now. */
export function checkFilter(filters: Filter[], data: FilterData): Warning[] {
  return wasm.checkFilter(filters, data);
}

/** Ids of the open tasks whose title, notes or label names contain every word of `query`. */
export function searchTasks(query: string, data: FilterData, options: FilterOptions): string[] {
  return wasm.searchTasks(query, data, defined(options));
}

/** Saves a filter; throws if the query does not parse. */
export function createFilter(input: FilterInput, id: string, now: number): SavedFilter {
  return wasm.createFilter(defined(input), id, now);
}

export function updateFilter(filter: SavedFilter, input: FilterInput, now: number): SavedFilter {
  return wasm.updateFilter(filter, defined(input), now);
}

/** Drops `undefined` values at every level, for inputs with nested optional fields. */
function deep<T>(input: T): T {
  if (Array.isArray(input)) return input.map(deep) as T;
  if (typeof input !== "object" || input === null) return input;
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, deep(value)])
  ) as T;
}

/** Projects, sections and labels to check ids and match names against. */
export interface Catalog {
  projects: Project[];
  sections: Section[];
  labels: Label[];
}

/** The app's own task defaults: what every unset field means. */
export function appDefaults(): TaskDefaults {
  return wasm.appDefaults();
}

/** Checks task defaults and returns them in canonical form. Throws the domain's message. */
export function cleanDefaults(defaults: TaskDefaults): TaskDefaults {
  return wasm.cleanDefaults(deep(defaults));
}

/**
 * The fields a new task starts with: typed values, then quick-add syntax, then the view's
 * context, then the project's defaults (and its parents'), then the global ones, then the app's.
 * `today` is the local date, `YYYY-MM-DD`. `order` is 0.
 */
export function resolveDefaults(layers: Layers, catalog: Catalog, today: string): NewTask {
  return wasm.resolveDefaults(deep(layers), catalog, today);
}

/** What quick-add parsing needs besides the text. */
export interface QuickAddOptions extends Catalog {
  /** Projects that belong to somebody else. */
  joinedProjects?: string[];
  /** Local date, `YYYY-MM-DD`. */
  today: string;
  /** Local time, `HH:MM:SS`. */
  now: string;
  /** The view's project, for `/Section` without `#Project`. */
  projectId?: string;
  /** String ranges to keep as plain text. */
  ignore?: Span[];
}

/**
 * Reads quick-add syntax (`#Project /Section @label p1 tomorrow 5pm every week`).
 * Token ranges are string indexes into `text`.
 */
export function parseQuickAdd(text: string, options: QuickAddOptions): QuickAdd {
  return wasm.parseQuickAdd(text, deep(options));
}

/** What a board needs besides the tasks. */
export interface BoardScope {
  /** Local date, `YYYY-MM-DD`. */
  today: string;
  /** The first day of the week, 1 (Monday) to 7 (Sunday); Monday when absent. */
  weekStart?: number;
  /** The project's sections (section boards). */
  sections?: Section[];
  /** Every label (label boards). */
  labels?: Label[];
}

/**
 * The columns of a board, every one of the kind (empty ones too), for `tasks` already selected
 * and sorted for the view. A subtask whose parent is on the board rides on its parent's card.
 */
export function boardColumns(tasks: Task[], by: Columns, scope: BoardScope): Column[] {
  return wasm.boardColumns(tasks, by, defined(scope));
}

/**
 * What dropping a card on a column (or on its own column, to reorder) does: the new section,
 * priority, label or due date, and position. Returns every changed task. Throws the domain's
 * message for a column that cannot take it.
 */
export function moveCard(
  tasks: Task[],
  by: Columns,
  step: Move,
  scope: BoardScope,
  now: number
): Task[] {
  return wasm.moveCard(tasks, by, defined(step), defined(scope), now);
}

/** The view context of a task added at the bottom of column `key`. */
export function boardPrefill(
  by: Columns,
  key: string,
  projectId: string | undefined,
  scope: BoardScope
): Context {
  return wasm.boardPrefill(by, key, projectId, defined(scope));
}

/**
 * Starts a timer on a task: a paused one resumes, a running one carries on, and unless
 * `parallel` every other running timer stops. Returns every entry it changed or created.
 */
export function startTimer(
  entries: TimeEntry[],
  taskId: string,
  id: string,
  now: number,
  parallel: boolean
): TimeEntry[] {
  return wasm.startTimer(entries, taskId, id, now, parallel);
}

export function pauseTimer(entry: TimeEntry, now: number): TimeEntry {
  return wasm.pauseTimer(entry, now);
}

/** Resumes a paused timer; unless `parallel` every other running timer stops. */
export function resumeTimer(
  entries: TimeEntry[],
  id: string,
  now: number,
  parallel: boolean
): TimeEntry[] {
  return wasm.resumeTimer(entries, id, now, parallel);
}

/** Stops a running (or paused) timer at `now`. */
export function stopTimer(entry: TimeEntry, now: number): TimeEntry {
  return wasm.stopTimer(entry, now);
}

/** A time entry added by hand; throws the domain's message when it makes no sense. */
export function createEntry(input: NewEntry, id: string, now: number): TimeEntry {
  return wasm.createEntry(defined(input), id, now);
}

export function updateEntry(entry: TimeEntry, patch: EntryPatch, now: number): TimeEntry {
  return wasm.updateEntry(entry, defined(patch), now);
}

/** Milliseconds worked on an entry, up to `now` while it runs, less paused time. */
export function entryDuration(entry: TimeEntry, now: number): number {
  return wasm.entryDuration(entry, now);
}

/** Time per task id (own, and with subtasks rolled in), for tasks with time logged. */
export function timeTotals(
  tasks: Task[],
  entries: TimeEntry[],
  now: number
): Record<string, TimeTotal> {
  return wasm.timeTotals(tasks, entries, now);
}

/** The day, week (from `weekStart`, 1 Monday to 7 Sunday) or month around `date`. */
export function timePeriod(period: TimePeriod, date: string, weekStart = 1): DateRange {
  return wasm.timePeriod(period, date, weekStart);
}

/** What a time report or CSV export covers. */
export interface TimeScope {
  /** `YYYY-MM-DD`. */
  from: string;
  /** `YYYY-MM-DD`. */
  to: string;
  /** Offset from UTC in minutes. */
  offsetMinutes: number;
  /** The current time in milliseconds, for running timers. */
  now: number;
}

/** Time logged over a range of local dates, grouped by task, project or label. */
export function timeSummary(
  tasks: Task[],
  entries: TimeEntry[],
  by: TimeGroup,
  scope: TimeScope
): TimeSummary {
  return wasm.timeSummary(tasks, entries, by, scope);
}

/** Everything the CSV export names. */
export interface TimeData {
  projects: Project[];
  labels: Label[];
  tasks: Task[];
  timeEntries: TimeEntry[];
}

/** The entries overlapping the range as CSV (RFC 4180, CRLF line ends, a header row). */
export function timeCsv(data: TimeData, scope: TimeScope): string {
  return wasm.timeCsv(data, scope);
}

/** Minutes in a typed duration (`45m`, `1h 30m`, `1:30`, `90`); throws when unreadable. */
export function parseDuration(text: string): number {
  return wasm.parseDuration(text);
}

// Sync accounts and membership (`docs/sync.md`, "Accounts").

/** Checks a new account's name, URL (https, or http on localhost) and CalDAV user name. */
export function createAccount(input: NewAccount, id: string, now: number): Account {
  return wasm.createAccount(defined(input), id, now);
}

export function calendarTitle(value: string): string {
  return wasm.calendarTitle(value);
}

/** Checks a stored plaintext sync record against the domain rules. */
export function checkSyncRecord(kind: RecordKind, data: unknown, id?: string): void {
  wasm.checkSyncRecord(kind, data, id);
}

/**
 * The account each record belongs to (`null` for local), in order: projects, sections, tasks
 * and time entries follow their top-level project; labels, filters, views and settings the
 * home account. Records may be whole store rows.
 */
export function recordAccounts(records: Member[], members: Members): (string | null)[] {
  return wasm.recordAccounts(records, defined(members));
}

/**
 * What the tasks left after a sync run need again, because another device deleted it while they
 * were edited: records to store and to push.
 */
export function revive(input: Revival, now: number): Revived {
  return wasm.revive(defined(input), now);
}

/**
 * Moves a top-level project and its sub-projects to an account, or makes them local with
 * `null`. Returns the projects that changed.
 */
export function moveToAccount(
  projects: Project[],
  id: string,
  account: string | null,
  now: number
): Project[] {
  return wasm.moveToAccount(projects, id, account ?? undefined, now);
}

/** The list a record belongs to: a project's own id, or the project of a section or task. */
export function listOf(kind: RecordKind, data: object): string | undefined {
  return wasm.listOf(kind, defined(data));
}

/** A record of a shared list: what its members see, and the fields only its owner sees. */
export type SharedParts = { shared: object; own: Record<string, unknown> };

/** Splits a project, section or task; throws for any other record. */
export function splitShared(kind: RecordKind, data: object): SharedParts {
  return wasm.splitShared(kind, defined(data));
}

/** Validates the parts of a shared record and joins them. */
export function joinShared(
  kind: RecordKind,
  id: string,
  list: string,
  parts: SharedParts
): Record<string, unknown> {
  return wasm.joinShared(kind, id, list, parts);
}

// Attachments (issue #5).

/**
 * Checks a picked file (size within the limit, a SHA-256 the caller computed) and cleans its
 * name and MIME type; throws the domain's message when the file cannot be attached.
 */
export function createAttachment(input: NewAttachment, id: string, now: number): Attachment {
  return wasm.createAttachment(input, id, now);
}

/** The largest file one attachment may hold, in bytes (25 MiB). */
export function attachmentMaxSize(): number {
  return wasm.attachmentMaxSize();
}

/** True for image types shown as thumbnails. SVG never is: it can carry scripts. */
export function isPreviewable(mimeType: string): boolean {
  return wasm.isPreviewable(mimeType);
}
