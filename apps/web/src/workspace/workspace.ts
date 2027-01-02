// The UI's in-memory model of the user's data. It loads everything from the local store once,
// applies every change through the shared domain (WebAssembly), updates memory first so the UI
// reacts at once, and writes the change to the store in one transaction. A failed write puts
// memory back as it was. Every action records its inverse, so any action can be undone.

import {
  type Attachment,
  type BoardScope,
  type Columns,
  type Context,
  checkProjectParent,
  cleanDefaults,
  completeAll,
  completeForever,
  completeTree,
  copyList,
  createAttachment,
  createEntry,
  createFilter,
  createInbox,
  createLabel,
  createProject,
  createSection,
  createTask,
  type EntryPatch,
  type FilterInput,
  type Label,
  type ListData,
  type Move,
  mergeList,
  moveCard,
  moveToAccount,
  type NewEntry,
  type NewProject,
  type NewTask,
  type Project,
  type ProjectPatch,
  pauseTimer,
  placeTask,
  planDelete,
  type Recurrence,
  recolorLabel,
  recordAccounts,
  renameLabel,
  renameSection,
  reopenTree,
  rescheduleTask,
  resolveDefaults,
  resumeTimer,
  type SavedFilter,
  type Section,
  setRecurrence,
  startTimer,
  stopTimer,
  type Task,
  type TaskDefaults,
  type TaskPatch,
  type TaskPlacement,
  type TimeEntry,
  type Typed,
  updateEntry,
  updateFilter,
  updateProject,
  updateTask,
  type ViewOptions,
} from "@taskies/wasm";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import {
  type BlobRow,
  type Change,
  type Device,
  type DeviceChange,
  deviceSnapshot,
  INBOX,
  isEmpty,
  KINDS,
  type Kind,
  type OutboxEntry,
  type ProjectMove,
  type Rows,
  SETTINGS,
  type Settings,
  type Snapshot,
  type Store,
  stampEntries,
} from "@web/store/types";
import { digest } from "@web/sync/digest";
import { projectAccounts } from "@web/sync/outbox";
import { dueDateTime, localDate, localDateTime, rescheduledLabel } from "@web/views/dates";
import { descendantTasks } from "@web/views/tree";
import { type DeletionPlan, type DeletionTarget, planDeletion } from "@web/workspace/deletion";
import { pendingGuard, reviewStored } from "@web/workspace/recovery";
import { copyProject } from "@web/workspace/transfer";
import { prepareUndo, UndoConflict } from "@web/workspace/undo";

export { INBOX } from "@web/store/types";

/** How many actions `undo` can take back. */
const UNDO_LIMIT = 50;

export type Undo = {
  /** What the action did, for the undo toast ("Task completed"). */
  label: string;
  change: Change;
  applied?: Change;
  reverse?: () => Promise<void>;
};

const DELETION_LABELS = {
  task: "Task deleted",
  section: "Section deleted",
  project: "Project deleted",
};

export type State = Snapshot & {
  /** The latest action that can be undone, if any. */
  undo: Undo | null;
  /** The latest failed write, shown to the user. */
  error: string | null;
};

export type Clock = () => number;
export type Ids = () => string;

/**
 * What the user typed or picked for a new task. Absent fields come from the defaults; `null`
 * for `due`, `start` or `recurrence` means "none" even when a default sets one.
 */
export type TaskInput = Partial<Omit<NewTask, "sectionId" | "parentId">> & {
  title: string;
  sectionId?: string | null;
  parentId?: string | null;
  recurrence?: Recurrence | null;
};

/** Where a new task comes from besides what the user typed. */
export type AddOptions = {
  id?: string;
  /** The view it is added from (Today, a label, a project section, an Upcoming day). */
  context?: Context;
  /** Fields read from quick-add syntax in the title. */
  parsed?: Typed;
  /** Labels named in the title that do not exist yet: created in the same undo step. */
  newLabels?: string[];
  /** Draft subtasks created in the same write as their parent. */
  subtasks?: string[];
};

/** Fields a caller may leave out when adding a project. */
export type ProjectInput = Partial<NewProject> & { name: string };

type Row = { id: string; order: number };

type WriteOptions = {
  secrets?: DeviceChange["secrets"];
  move?: ProjectMove;
  blobs?: BlobRow[];
  revision?: number;
  parent?: Task;
};

const CHANGED_DURING_MOVE = "The records changed. Try moving them again.";

/**
 * Watches local writes for sync (`docs/sync.md`, "Client Engine"): `record` returns the outbox
 * entries to store in the same transaction as the change, `written` hears that it committed.
 */
export interface Recorder {
  complete?(
    id: string,
    now: number,
    all: boolean,
    matches?: CompletionTarget
  ): Promise<boolean> | undefined;
  record(input: RecordChange): DeviceChange | undefined;
  download?(id: string): Promise<Blob | undefined>;
  /** Leaves out what `record` would refuse, for writes that keep the rest (a backup). */
  allowed?(before: Snapshot, change: Change): Change;
  written(device: DeviceChange | undefined): void;
}

export type RecordChange = {
  before: Snapshot;
  after: Snapshot;
  change: Change;
  move?: ProjectMove;
  pending?: OutboxEntry[];
  deletion?: { account: string | null; accounts: Device["accounts"] };
};

/** Rechecks a notification's target across asynchronous linked completion. */
export type CompletionTarget = (task: Task | undefined) => boolean;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function byOrder<T extends { order: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.order - b.order);
}

function nextOrder(items: { order: number }[]): number {
  return items.reduce((max, item) => Math.max(max, item.order + 1), 0);
}

export class Workspace {
  private state: State;
  private readonly listeners = new Set<() => void>();
  private history: Undo[] = [];
  private recorder: Recorder | undefined;

  private constructor(
    private readonly store: Store,
    snapshot: Snapshot,
    private readonly now: Clock,
    private readonly id: Ids,
    private readonly recovery: ReturnType<typeof reviewStored>
  ) {
    this.state = {
      projects: byOrder(snapshot.projects),
      sections: byOrder(snapshot.sections),
      labels: byOrder(snapshot.labels),
      tasks: byOrder(snapshot.tasks),
      filters: byOrder(snapshot.filters),
      views: snapshot.views,
      settings: snapshot.settings,
      timeEntries: [...snapshot.timeEntries].sort((a, b) => a.startedAt - b.startedAt),
      attachments: [...snapshot.attachments].sort((a, b) => a.createdAt - b.createdAt),
      undo: null,
      error: recovery.warning,
    };
  }

  /** Loads the store and creates the Inbox on first run. */
  static async open(store: Store, now: Clock = Date.now, id: Ids = newId): Promise<Workspace> {
    const snapshot = await store.load();
    const recovery = reviewStored(snapshot);
    const inboxProjects: Project[] = [];
    const storedInbox = snapshot.projects.find((project) => project.id === INBOX);
    if (!storedInbox) {
      const inbox = createInbox(INBOX, now());
      snapshot.projects.push(inbox);
      // A damaged Inbox can be replaced in memory without overwriting its original.
      if (!recovery.hidden.get("projects")?.has(INBOX)) inboxProjects.push(inbox);
    }
    snapshot.projects = snapshot.projects.map((project) => {
      const inbox = project.id === INBOX;
      if (project.inbox === inbox && (!inbox || (!project.account && !project.parentId))) {
        return project;
      }
      const fixed = inbox
        ? { ...project, inbox, account: null, parentId: null }
        : { ...project, inbox };
      inboxProjects.push(fixed);
      return fixed;
    });
    if (inboxProjects.length) await store.write({ projects: { put: inboxProjects } });
    return new Workspace(store, snapshot, now, id, recovery);
  }

  /** Hidden rows still exist on disk. They are neither tombstones nor free ids. */
  quarantined(kind: Kind, id: string): boolean {
    return this.recovery.hidden.get(kind)?.has(id) ?? false;
  }

  pendingGuard() {
    return pendingGuard(this.state, this.recovery.hidden);
  }

  getState = (): State => this.state;

  /** Records every local write for sync from now on (the sync engine). */
  track(recorder: Recorder | undefined): void {
    this.recorder = recorder;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  inbox(): Project {
    const inbox = this.state.projects.find((project) => project.inbox);
    if (!inbox) {
      throw new Error("The Inbox is missing");
    }
    return inbox;
  }

  task(id: string): Task | undefined {
    return this.state.tasks.find((task) => task.id === id);
  }

  project(id: string): Project | undefined {
    return this.state.projects.find((project) => project.id === id);
  }

  section(id: string): Section | undefined {
    return this.state.sections.find((section) => section.id === id);
  }

  label(id: string): Label | undefined {
    return this.state.labels.find((label) => label.id === id);
  }

  // Tasks

  /**
   * Adds a task. Fields the user did not type come from quick-add syntax (`options.parsed`),
   * then the view (`options.context`), then the project's defaults, then the global ones
   * (`resolveDefaults`). A subtask always goes to its parent's project and section.
   */
  async addTask(input: TaskInput, options: AddOptions = {}): Promise<Task> {
    const parent = input.parentId ? this.require(input.parentId) : undefined;
    const now = this.now();
    const { task, labels } = this.prepareTask(input, options, now, parent);
    const children = (options.subtasks ?? []).map(
      (title, order) => this.prepareTask({ title, order, parentId: task.id }, {}, now, task).task
    );
    const change: Change = { tasks: { put: [task, ...children] } };
    if (labels.length) change.labels = { put: labels };
    await this.commit("Task added", change, { parent });
    return task;
  }

  private prepareTask(input: TaskInput, options: AddOptions, now: number, parent?: Task) {
    const { order, sectionId: typedSection, parentId, ...rest } = input;
    const created = this.newLabels(options.newLabels ?? [], now);
    const typed: Typed = {
      ...rest,
      sectionId: typedSection ?? undefined,
      projectId: parent?.projectId ?? input.projectId,
    };
    const context: Context | undefined = parent
      ? { projectId: parent.projectId, sectionId: parent.sectionId ?? undefined }
      : options.context;
    const fields = resolveDefaults(
      { global: this.settings().defaults, context, parsed: options.parsed, typed },
      {
        projects: this.state.projects,
        sections: this.state.sections,
        labels: [...this.state.labels, ...created.labels],
      },
      localDate(new Date(now))
    );
    const projectId = parent?.projectId ?? fields.projectId;
    const sectionId = parent ? parent.sectionId : (fields.sectionId ?? null);
    const siblings = this.state.tasks.filter(
      (task) =>
        task.projectId === projectId &&
        task.sectionId === sectionId &&
        task.parentId === (parentId ?? null)
    );
    const task = createTask(
      {
        ...fields,
        projectId,
        sectionId: sectionId ?? undefined,
        parentId: parentId ?? undefined,
        labels: [...new Set([...(fields.labels ?? []), ...created.ids])],
        order: order ?? nextOrder(siblings),
      },
      options.id ?? this.id(),
      now
    );
    return { task, labels: created.labels };
  }

  /** Labels for `names`: existing ones by name (any case), new ones created but not stored. */
  private newLabels(names: string[], now: number): { ids: string[]; labels: Label[] } {
    const ids: string[] = [];
    const labels: Label[] = [];
    let order = nextOrder(this.state.labels);
    for (const name of names) {
      const key = name.trim().toLowerCase();
      const existing = [...this.state.labels, ...labels].find(
        (label) => label.name.toLowerCase() === key
      );
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      const label = createLabel({ name, order: order++ }, this.id(), now);
      labels.push(label);
      ids.push(label.id);
    }
    return { ids, labels };
  }

  async updateTask(id: string, patch: TaskPatch): Promise<Task> {
    const after = updateTask(this.require(id), patch, this.now());
    await this.commit("Task updated", { tasks: { put: [after] } });
    return after;
  }

  /**
   * Moves a task to another day (a calendar drop): the due date keeps its time, and the start
   * date moves by the same number of days.
   */
  async rescheduleTask(id: string, date: string): Promise<Task> {
    const now = this.now();
    const after = rescheduleTask(this.require(id), date, now);
    const today = localDate(new Date(now));
    await this.commit(after.due ? rescheduledLabel(after.due, today) : "Task updated", {
      tasks: { put: [after] },
    });
    return after;
  }

  /** Moves several tasks to one day, each keeping its time, in one undo step. */
  async rescheduleTasks(ids: string[], date: string): Promise<void> {
    const now = this.now();
    const put = ids.map((id) => rescheduleTask(this.require(id), date, now));
    await this.commit(`${put.length} ${put.length === 1 ? "task" : "tasks"} rescheduled`, {
      tasks: { put },
    });
  }

  /** Moves a task, with its subtasks, to a project, section, parent, or position. */
  async moveTask(id: string, target: TaskPlacement): Promise<void> {
    const before = this.state;
    const task = this.require(id);
    const changed = placeTask(before.tasks, id, target, this.now());
    const destination = changed.find((row) => row.id === id)?.projectId;
    const change: Change = { tasks: { put: changed } };
    if (!destination || destination === task.projectId) {
      await this.commit("Task moved", change);
      return;
    }
    const projects = projectAccounts(before.projects);
    const revision = await this.moveRevision(before, { kind: "task", id }, destination);
    const changedIds = new Set(changed.map((row) => row.id));
    const dependent =
      projects.get(task.projectId) !== projects.get(destination)
        ? filesAndTimeFor(
            before,
            before.tasks.filter((row) => row.projectId === task.projectId && changedIds.has(row.id))
          )
        : undefined;
    const blobs = dependent ? await this.verifiedFiles(dependent.attachments.put) : undefined;
    if (before !== this.state) throw new Error(CHANGED_DURING_MOVE);
    await this.commit("Task moved", { ...change, ...dependent }, { blobs, revision });
  }

  /**
   * Moves a board card to another column (new section, priority, label or due date) or another
   * position, as the domain's `moveCard` says.
   */
  async moveCard(by: Columns, step: Move, scope: BoardScope): Promise<void> {
    this.require(step.id);
    const changed = moveCard(this.state.tasks, by, step, scope, this.now());
    await this.commit("Task moved", { tasks: { put: changed } });
  }

  /**
   * Completes an open task or reopens a completed one (and its parents). A recurring task moves
   * to its next date instead and stays open. Throws while the task has open subtasks.
   */
  async toggleTask(id: string): Promise<void> {
    if (this.require(id).completedAt !== null) {
      const changed = reopenTree(this.state.tasks, id, this.now());
      await this.commit("Task reopened", { tasks: { put: changed } });
      return;
    }
    await this.completeTask(id);
  }

  /** A delayed completion belongs to the same task occurrence that started it. */
  async completeOccurrence(id: string, occurrence?: string): Promise<boolean> {
    return this.completeTask(id, (task) => {
      if (!task || task.completedAt !== null) return false;
      if (!task.recurrence) return occurrence === undefined;
      // A recurring completion without an occurrence cannot be tied to the current date.
      return !!task.due && occurrence === dueDateTime(task.due);
    });
  }

  private async completeTask(id: string, matches?: CompletionTarget): Promise<boolean> {
    if (matches && !matches(this.task(id))) return false;
    const now = this.now();
    const linked = this.recorder?.complete?.(id, now, false, matches);
    if (linked && (await linked)) return true;
    if (matches && !matches(this.task(id))) return false;
    const clock = new Date(now);
    const { changed, rescheduled } = completeTree(
      this.completionScope(id),
      id,
      now,
      localDateTime(clock)
    );
    const label = rescheduled ? rescheduledLabel(rescheduled, localDate(clock)) : "Task completed";
    await this.commit(label, { tasks: { put: changed } });
    return true;
  }

  private completionScope(id: string): Task[] {
    const task = this.task(id);
    return task ? [task, ...descendantTasks(this.state.tasks, id)] : [];
  }

  /**
   * "Complete all": completes a task with its open subtasks in one undo step. A recurring task
   * moves to its next date instead, its subtasks open again for the next occurrence.
   */
  async completeAll(id: string): Promise<void> {
    this.require(id);
    const now = this.now();
    const linked = this.recorder?.complete?.(id, now, true);
    if (linked && (await linked)) return;
    const clock = new Date(now);
    const { changed, rescheduled } = completeAll(
      this.completionScope(id),
      id,
      now,
      localDateTime(clock)
    );
    const label = rescheduled
      ? rescheduledLabel(rescheduled, localDate(clock))
      : changed.length > 1
        ? `${changed.length} tasks completed`
        : "Task completed";
    await this.commit(label, { tasks: { put: changed } });
  }

  /**
   * Sets how a task repeats, or stops it repeating with `null`. A task without a due date
   * becomes due today.
   */
  async setRecurrence(id: string, recurrence: Recurrence | null): Promise<Task> {
    const now = this.now();
    const after = setRecurrence(this.require(id), recurrence, localDate(new Date(now)), now);
    await this.commit(recurrence ? "Repeat set" : "Repeat removed", { tasks: { put: [after] } });
    return after;
  }

  /** Stops a recurring task repeating and completes it. Throws while it has open subtasks. */
  async completeForever(id: string): Promise<void> {
    this.require(id);
    const now = this.now();
    const clock = new Date(now);
    const { changed } = completeForever(this.state.tasks, id, now, localDateTime(clock));
    await this.commit("Task completed", { tasks: { put: changed } });
  }

  /** Deletes a task and its subtasks. */
  async deleteTask(id: string): Promise<void> {
    await this.deleteUnchanged({ kind: "task", id });
  }

  planDeletion(target: DeletionTarget): DeletionPlan {
    return planDeletion(this.state, target);
  }

  private async deleteUnchanged(target: DeletionTarget): Promise<void> {
    if (await this.deletePlan(this.planDeletion(target))) {
      throw new Error("The affected records changed before they could be deleted.");
    }
  }

  /** Returns a revised plan if the saved scope changed after it was shown. */
  async deletePlan(reviewed: DeletionPlan): Promise<DeletionPlan | undefined> {
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { snapshot, device, revision } = await this.store.readSync();
        reviewStored(snapshot);
        const current = planDeletion(snapshot, reviewed.target);
        if (current.account !== reviewed.account || (current.account && !this.recorder)) {
          throw new Error("This item's sync account changed. Reload Taskies before deleting.");
        }
        if (
          current.name !== reviewed.name ||
          JSON.stringify(current.change) !== JSON.stringify(reviewed.change)
        ) {
          return current;
        }
        const { change } = current;
        const recorded = this.recorder?.record({
          before: snapshot,
          after: apply(snapshot, change),
          change,
          pending: device.outbox,
          deletion: { account: current.account, accounts: device.accounts },
        });
        const saved = await this.store.write(change, recorded, undefined, undefined, revision);
        if (saved == null) continue;
        stampEntries(recorded, saved);
        this.set({ ...apply(this.state, change), error: null });
        this.recorder?.written(recorded);
        this.rememberUndo({
          label: DELETION_LABELS[current.target.kind],
          change: inverse(snapshot, change),
          applied: change,
        });
        return;
      }
      throw new Error("Another tab is still saving changes. Try again shortly.");
    } catch (error) {
      log("error", "web.store.delete.failed", { error: message(error) });
      this.set({ error: `Could not delete: ${message(error)}` });
      throw error;
    }
  }

  // Time tracking (#17)

  entry(id: string): TimeEntry | undefined {
    return this.state.timeEntries.find((entry) => entry.id === id);
  }

  /** Timers that run now, paused or not, oldest first. */
  timers(): TimeEntry[] {
    return this.state.timeEntries.filter((entry) => entry.endedAt === null);
  }

  /** True when several timers may run at once (a setting); otherwise one at a time. */
  parallelTimers(): boolean {
    return this.settings().parallelTimers ?? false;
  }

  async setParallelTimers(parallel: boolean): Promise<void> {
    await this.commit("Setting saved", {
      settings: { put: [{ ...this.settings(), parallelTimers: parallel }] },
    });
  }

  /**
   * Starts a timer on a task. A paused one resumes; unless parallel timers are allowed, the
   * running one stops first. Nothing changes when the task's timer already runs.
   */
  async startTimer(taskId: string): Promise<void> {
    this.require(taskId);
    const changed = startTimer(
      this.state.timeEntries,
      taskId,
      this.id(),
      this.now(),
      this.parallelTimers()
    );
    if (changed.length) {
      await this.commit("Timer started", { timeEntries: { put: changed } });
    }
  }

  async pauseTimer(id: string): Promise<void> {
    const paused = pauseTimer(this.requireEntry(id), this.now());
    await this.commit("Timer paused", { timeEntries: { put: [paused] } });
  }

  async resumeTimer(id: string): Promise<void> {
    this.requireEntry(id);
    const changed = resumeTimer(this.state.timeEntries, id, this.now(), this.parallelTimers());
    await this.commit("Timer resumed", { timeEntries: { put: changed } });
  }

  async stopTimer(id: string): Promise<void> {
    const stopped = stopTimer(this.requireEntry(id), this.now());
    await this.commit("Timer stopped", { timeEntries: { put: [stopped] } });
  }

  /** Adds time by hand: a start, and an end or a duration in minutes. */
  async addEntry(input: NewEntry): Promise<TimeEntry> {
    this.require(input.taskId);
    const entry = createEntry(input, this.id(), this.now());
    await this.commit("Time added", { timeEntries: { put: [entry] } });
    return entry;
  }

  async updateEntry(id: string, patch: EntryPatch): Promise<TimeEntry> {
    const after = updateEntry(this.requireEntry(id), patch, this.now());
    await this.commit("Time updated", { timeEntries: { put: [after] } });
    return after;
  }

  async deleteEntry(id: string): Promise<void> {
    this.requireEntry(id);
    await this.commit("Time deleted", { timeEntries: { delete: [id] } });
  }

  // Attachments (#5)

  attachment(id: string): Attachment | undefined {
    return this.state.attachments.find((attachment) => attachment.id === id);
  }

  async addAttachment(
    taskId: string,
    file: { name: string; type: string; bytes: ArrayBuffer }
  ): Promise<Attachment> {
    this.require(taskId);
    const digest = await crypto.subtle.digest("SHA-256", file.bytes);
    const attachment = createAttachment(
      {
        taskId,
        name: file.name,
        mimeType: file.type,
        size: file.bytes.byteLength,
        sha256: hex(digest),
      },
      this.id(),
      this.now()
    );
    await this.commit(
      "File attached",
      { attachments: { put: [attachment] } },
      {
        blobs: [{ id: attachment.id, bytes: new Blob([file.bytes]) }],
      }
    );
    return attachment;
  }

  async deleteAttachment(id: string): Promise<void> {
    if (!this.attachment(id)) {
      throw new Error("This attachment no longer exists");
    }
    await this.commit("Attachment deleted", { attachments: { delete: [id] } });
  }

  /** An attachment's bytes, or `undefined` when they are not on this device. */
  blob(id: string): Promise<Blob | undefined> {
    return this.store.getBlob(id);
  }

  cacheAttachment(attachment: Attachment, bytes: Blob): Promise<boolean> {
    return this.store.putBlob({ id: attachment.id, bytes }, attachment.sha256);
  }

  /** The ids of the attachments whose bytes are on this device. */
  blobIds(): Promise<string[]> {
    return this.store.blobIds();
  }

  // Projects

  async addProject(input: string | ProjectInput): Promise<Project> {
    const fields = typeof input === "string" ? { name: input } : input;
    const siblings = this.state.projects.filter(
      (project) => project.parentId === (fields.parentId ?? null)
    );
    const project = createProject(
      {
        name: fields.name,
        parentId: fields.parentId ?? undefined,
        color: fields.color ?? undefined,
        order: fields.order ?? nextOrder(siblings),
        // Sub-projects carry their parent's account (membership follows the top-level
        // project); new top-level ones go to the default unless the caller picks one ("" for
        // local).
        account: fields.parentId
          ? (this.project(fields.parentId)?.account ?? undefined)
          : (fields.account ?? this.settings().defaultAccount),
      },
      this.id(),
      this.now()
    );
    await this.commit("Project added", { projects: { put: [project] } });
    return project;
  }

  async updateProject(id: string, patch: ProjectPatch): Promise<Project> {
    const before = this.state;
    const project = this.requireProject(id);
    if (patch.parentId) checkProjectParent(before.projects, id, patch.parentId);
    const after = updateProject(project, patch, this.now());
    let revision: number | undefined;
    if (after.parentId !== project.parentId) {
      const owners = projectAccounts(before.projects);
      const destination = after.parentId ? owners.get(after.parentId) : (after.account ?? null);
      if (owners.get(id) !== destination) {
        throw new Error("Move the project to the other account before changing its parent.");
      }
      revision = await this.moveRevision(before, { kind: "project", id }, after.parentId);
      if (before !== this.state) throw new Error(CHANGED_DURING_MOVE);
    }
    await this.commit("Project updated", { projects: { put: [after] } }, { revision });
    return after;
  }

  async renameProject(id: string, name: string): Promise<Project> {
    return this.updateProject(id, { name });
  }

  /** Deletes a project with its sub-projects, sections and tasks. The Inbox stays. */
  async deleteProject(id: string): Promise<void> {
    await this.deleteUnchanged({ kind: "project", id });
  }

  /**
   * Moves a top-level project, with its sub-projects and everything in them, to a sync account
   * or makes it local (`null`). Every record of the projects is written again, so the next sync
   * pushes it to the new account and deletes it from the old one.
   */
  async moveToAccount(
    id: string,
    account: string | null,
    prepareViews?: (projects: ReadonlyMap<string, string>) => void
  ): Promise<string> {
    const before = this.state;
    const moved = moveToAccount(before.projects, id, account, this.now());
    if (!moved.length) return id;
    const source = this.project(id)?.account;
    const revision = await this.moveRevision(before, { kind: "project", id });
    if (source && account) {
      const plan = copyProject(before, moved, id, source, account, this.id);
      const blobs = await this.verifiedFiles(
        before.attachments.filter(({ id }) => plan.files.has(id)),
        plan.files
      );
      if (before !== this.state) throw new Error(CHANGED_DURING_MOVE);
      prepareViews?.(plan.projects);
      await this.write(plan.put, { move: plan.move, blobs, revision });
      return plan.id;
    }
    const ids = new Set(moved.map((project) => project.id));
    const tasks = before.tasks.filter((task) => ids.has(task.projectId));
    const filesAndTime = filesAndTimeFor(before, tasks);
    const blobs = await this.verifiedFiles(filesAndTime.attachments.put);
    if (before !== this.state) throw new Error(CHANGED_DURING_MOVE);
    await this.commit(
      "Project moved",
      {
        projects: { put: moved },
        sections: { put: before.sections.filter((section) => ids.has(section.projectId)) },
        tasks: { put: tasks },
        ...filesAndTime,
      },
      { blobs, revision }
    );
    return id;
  }

  private async moveRevision(
    before: Snapshot,
    target: DeletionTarget,
    destination?: string | null
  ): Promise<number> {
    const { snapshot, revision } = await this.store.readSync();
    reviewStored(snapshot);
    const reviewed = planDeletion(before, target);
    const current = planDeletion(snapshot, target);
    const owners = projectAccounts(snapshot.projects);
    if (
      current.account !== reviewed.account ||
      JSON.stringify(current.change) !== JSON.stringify(reviewed.change) ||
      (destination &&
        (!owners.has(destination) ||
          owners.get(destination) !== projectAccounts(before.projects).get(destination)))
    ) {
      throw new Error(CHANGED_DURING_MOVE);
    }
    return revision;
  }

  private async verifiedFiles(rows: Attachment[], copies?: ReadonlyMap<string, string>) {
    const blobs: BlobRow[] = [];
    for (const row of rows) {
      const bytes =
        (await this.blob(row.id)) ??
        (await this.recorder?.download?.(row.id).catch(() => undefined));
      if (!bytes || bytes.size !== row.size || (await digest(bytes)) !== row.sha256.toLowerCase()) {
        throw new Error(
          "An attachment could not be downloaded or verified. The move was canceled."
        );
      }
      blobs.push({ id: copies?.get(row.id) ?? row.id, bytes });
    }
    return blobs;
  }

  /**
   * The ids of the projects, sections, tasks, time entries and attachments that belong to an
   * account.
   */
  accountRecords(account: string, snapshot: Snapshot = this.state): Change {
    const members = {
      projects: snapshot.projects,
      tasks: snapshot.tasks.map((task) => ({ id: task.id, projectId: task.projectId })),
    };
    const owned = <T extends { id: string }>(kind: string, rows: T[]): string[] => {
      const accounts = recordAccounts(
        rows.map((row) => ({ ...row, kind }) as never),
        members
      );
      return rows.filter((_, index) => accounts[index] === account).map((row) => row.id);
    };
    return {
      projects: { delete: owned("projects", snapshot.projects) },
      sections: { delete: owned("sections", snapshot.sections) },
      tasks: { delete: owned("tasks", snapshot.tasks) },
      timeEntries: { delete: owned("timeEntries", snapshot.timeEntries) },
      attachments: { delete: owned("attachments", snapshot.attachments) },
    };
  }

  /**
   * Chooses the account labels, saved filters, view options and settings follow (`undefined`
   * keeps them local). They are written again, so the next sync moves them.
   */
  async setHomeAccount(account: string | undefined): Promise<void> {
    const { homeAccount: _, ...rest } = this.settings();
    await this.commit("Setting saved", {
      settings: { put: [account ? { ...rest, homeAccount: account } : rest] },
      labels: { put: this.state.labels },
      filters: { put: this.state.filters },
      views: { put: this.state.views },
    });
  }

  /** Chooses the account new projects go to (`undefined` for local). */
  async setDefaultAccount(account: string | undefined): Promise<void> {
    const { defaultAccount: _, ...rest } = this.settings();
    await this.commit("Setting saved", {
      settings: { put: [account ? { ...rest, defaultAccount: account } : rest] },
    });
  }

  /**
   * Stores what a sync brought in, with the device data of the run (sync meta, cleared outbox
   * entries, account state), in one transaction. Not recorded for sync and not undoable.
   */
  async applyRemote(change: Change, device: DeviceChange = {}): Promise<void> {
    const before = this.state;
    if (!isEmpty(change)) this.set({ ...apply(before, change) });
    try {
      await this.store.write(change, device, this.expectedRows(before, change));
    } catch (error) {
      log("error", "web.sync.apply.failed", { error: message(error) });
      this.set(rollback(this.state, before, change));
      throw error;
    }
  }

  async applySync(change: Change, device: DeviceChange, revision: number): Promise<number | null> {
    const stored = await this.store.write(change, device, undefined, undefined, revision);
    if (stored == null) return null;
    stampEntries(device, stored);
    this.clearReplacedUnreadableRows(change);
    if (!isEmpty(change)) this.set(apply(this.state, change));
    return stored;
  }

  /** Makes an independent list with fresh IDs under the selected account. */
  async importListCopy(source: ListData, account: string): Promise<Project> {
    const { project, sections, tasks } = copyList(
      source,
      this.id(),
      account,
      source.sections.map(() => this.id()),
      source.tasks.map(() => this.id())
    );
    await this.commit("List copied", {
      projects: { put: [project] },
      sections: { put: sections },
      tasks: { put: tasks },
    });
    return project;
  }

  /** Makes a private copy only if the list still matches the reviewed source. */
  async copyReviewedList(source: ListData, account: string): Promise<Project> {
    const before = this.state;
    if (!matchesList(before, source)) {
      throw new Error("The shared list changed. Review the current list before copying again.");
    }
    const [owner] = recordAccounts([{ kind: "projects", id: source.project.id }], before);
    if (!account || owner !== account) {
      throw new Error("The list must be available to this Taskies account.");
    }
    return this.importListCopy(source, account);
  }

  /** Writes only the reviewed merge. The normal store transaction also checks touched task rows. */
  async mergeReviewedLists(
    source: ListData,
    destination: ListData,
    account: string
  ): Promise<void> {
    const before = this.state;
    if (!matchesList(before, source) || !matchesList(before, destination)) {
      throw new Error("One of the lists changed. Review the current lists before merging again.");
    }
    const owners = recordAccounts(
      [source, destination].map(({ project }) => ({ kind: "projects" as const, id: project.id })),
      before
    );
    if (!account || !owners.every((owner) => owner === account)) {
      throw new Error("Both lists must belong to this Taskies account.");
    }
    const { sections, tasks } = mergeList(
      { ...source, project: { ...source.project, account } },
      { ...destination, project: { ...destination.project, account } },
      source.sections.map(() => this.id()),
      source.tasks.map(() => this.id())
    );
    if (!sections.length && !tasks.length) return;
    await this.commit("Lists merged", {
      ...(sections.length ? { sections: { put: sections } } : {}),
      ...(tasks.length ? { tasks: { put: tasks } } : {}),
    });
  }

  // Sections

  async addSection(projectId: string, name: string): Promise<Section> {
    this.requireProject(projectId);
    const siblings = this.state.sections.filter((section) => section.projectId === projectId);
    const section = createSection(
      { projectId, name, order: nextOrder(siblings) },
      this.id(),
      this.now()
    );
    await this.commit("Section added", { sections: { put: [section] } });
    return section;
  }

  async renameSection(id: string, name: string): Promise<Section> {
    const after = renameSection(this.requireSection(id), name, this.now());
    await this.commit("Section renamed", { sections: { put: [after] } });
    return after;
  }

  async reorderSection(id: string, order: number): Promise<void> {
    const section = { ...this.requireSection(id), order, updatedAt: this.now() };
    await this.commit("Section moved", { sections: { put: [section] } });
  }

  /** Deletes a section and the tasks in it. */
  async deleteSection(id: string): Promise<void> {
    await this.deleteUnchanged({ kind: "section", id });
  }

  // Labels

  async addLabel(name: string, color?: string): Promise<Label> {
    const label = createLabel(
      { name, color, order: nextOrder(this.state.labels) },
      this.id(),
      this.now()
    );
    if (this.state.labels.some((other) => other.name.toLowerCase() === label.name.toLowerCase())) {
      throw new Error(`A label named ${label.name} already exists`);
    }
    await this.commit("Label added", { labels: { put: [label] } });
    return label;
  }

  async renameLabel(id: string, name: string): Promise<Label> {
    const after = renameLabel(this.requireLabel(id), name, this.now());
    if (
      this.state.labels.some(
        (other) => other.id !== id && other.name.toLowerCase() === after.name.toLowerCase()
      )
    ) {
      throw new Error(`A label named ${after.name} already exists`);
    }
    await this.commit("Label renamed", { labels: { put: [after] } });
    return after;
  }

  /** Gives a label another palette colour (empty for the default). */
  async recolorLabel(id: string, color: string): Promise<Label> {
    const after = recolorLabel(this.requireLabel(id), color, this.now());
    await this.commit("Label updated", { labels: { put: [after] } });
    return after;
  }

  /** Deletes a label and removes it from every task. */
  async deleteLabel(id: string): Promise<void> {
    const { labels, tasks } = this.state;
    const plan = planDelete({ labels, tasks }, "label", id, this.now());
    await this.commit("Label deleted", {
      labels: { delete: plan.deleted.labels },
      tasks: { put: plan.changedTasks },
    });
  }

  // Saved filters and view options

  savedFilter(id: string): SavedFilter | undefined {
    return this.state.filters.find((filter) => filter.id === id);
  }

  /** Saves a filter. Throws, saving nothing, if the query does not parse. */
  async addFilter(input: FilterInput): Promise<SavedFilter> {
    const filter = createFilter(
      { ...input, order: input.order ?? nextOrder(this.state.filters) },
      this.id(),
      this.now()
    );
    await this.commit("Filter added", { filters: { put: [filter] } });
    return filter;
  }

  async updateFilter(id: string, input: FilterInput): Promise<SavedFilter> {
    const before = this.savedFilter(id);
    if (!before) {
      throw new Error("This filter no longer exists");
    }
    const after = updateFilter(before, input, this.now());
    await this.commit("Filter updated", { filters: { put: [after] } });
    return after;
  }

  async deleteFilter(id: string): Promise<void> {
    const { deleted } = planDelete({ filters: this.state.filters }, "filter", id);
    await this.commit("Filter deleted", {
      filters: { delete: deleted.filters },
      views: { delete: deleted.views },
    });
  }

  // Settings and task defaults

  /** The settings row, or empty settings before anything was saved. */
  settings(): Settings {
    return (
      this.state.settings.find((row) => row.id === SETTINGS) ?? {
        id: SETTINGS,
        order: 0,
        defaults: {},
      }
    );
  }

  /** Sets when all-day reminders and daily overdue reminders ring (`HH:MM:SS`). */
  async setReminderTime(time: string): Promise<void> {
    await this.commit("Setting saved", {
      settings: { put: [{ ...this.settings(), reminderTime: time }] },
    });
  }

  /** Sets when notifications are postponed, or clears the policy. */
  async setQuietHours(quietHours: Settings["quietHours"]): Promise<void> {
    if (quietHours && quietHours.start === quietHours.end) {
      throw new Error("Choose different times for the start and end of quiet hours.");
    }
    const { quietHours: _previous, ...settings } = this.settings();
    await this.commit("Setting saved", {
      settings: { put: [{ ...settings, ...(quietHours && { quietHours }) }] },
    });
  }

  /** Sets the daily summary's local time, or turns it off. */
  async setDailySummaryTime(time?: string): Promise<void> {
    const { dailySummaryTime: _previous, ...settings } = this.settings();
    await this.commit("Setting saved", {
      settings: { put: [{ ...settings, ...(time && { dailySummaryTime: time }) }] },
    });
  }

  /** Sets the global task defaults. New tasks use them; existing tasks stay as they are. */
  async setDefaults(defaults: TaskDefaults): Promise<void> {
    const clean = cleanDefaults(defaults);
    await this.commit("Defaults saved", {
      settings: { put: [{ ...this.settings(), defaults: clean }] },
    });
  }

  /** "Reset to app defaults": clears every global default. */
  async resetDefaults(): Promise<void> {
    await this.commit("Defaults reset", {
      settings: { put: [{ ...this.settings(), defaults: {} }] },
    });
  }

  /** Sets a project's task defaults, or removes them with `null`. */
  async setProjectDefaults(id: string, defaults: TaskDefaults | null): Promise<Project> {
    return this.updateProject(id, { defaults: defaults ? cleanDefaults(defaults) : null });
  }

  /** Display options for a list (`today`, `project:<id>`, `label:<id>`, `filter:<id>`). */
  viewOptions(view: string): ViewOptions | undefined {
    return this.state.views.find((setting) => setting.id === view)?.options;
  }

  async setViewOptions(view: string, options: ViewOptions): Promise<void> {
    await this.commit("View changed", { views: { put: [{ id: view, order: 0, options }] } });
  }

  // Backup and restore

  /** Everything the workspace holds, as the store keeps it (for backups). */
  snapshot(): Snapshot {
    return pick(this.state);
  }

  async importBackup(
    imported: Change,
    files: { id: string; bytes: ArrayBuffer }[] = []
  ): Promise<void> {
    const change = this.recorder?.allowed?.(this.snapshot(), imported) ?? imported;
    if (isEmpty(change)) {
      return;
    }
    const wanted = new Set((change.attachments?.put ?? []).map((attachment) => attachment.id));
    const blobs = files
      .filter((file) => wanted.has(file.id))
      .map(({ id, bytes }) => ({ id, bytes: new Blob([bytes]) }));
    await this.commit("Backup imported", change, { blobs });
  }

  // AI helper (`docs/assistant.md`)

  /** Apply exactly the helper changes the person reviewed, as one synced undo step. */
  async applyTools(label: string, change: Change): Promise<void> {
    if (!isEmpty(change)) await this.commit(label, change);
  }

  // Undo and messages

  /** Takes back the latest action. */
  async undo(): Promise<void> {
    const last = this.history.pop();
    if (!last) {
      return;
    }
    try {
      if (last.reverse) await last.reverse();
      else {
        const change = last.applied
          ? prepareUndo(this.state, last.change, last.applied, this.now())
          : last.change;
        if (!isEmpty(change)) await this.write(change);
      }
    } catch (error) {
      if (!(error instanceof UndoConflict)) this.history.push(last);
      else if (this.state.undo === last) this.dismissUndo();
      throw error;
    }
    if (this.state.undo === last) this.dismissUndo();
  }

  dismissError(): void {
    this.set({ error: null });
  }

  dismissUndo(): void {
    this.set({ undo: null });
  }

  private require(id: string): Task {
    const task = this.task(id);
    if (!task) {
      throw new Error("This task no longer exists");
    }
    return task;
  }

  private requireEntry(id: string): TimeEntry {
    const entry = this.entry(id);
    if (!entry) {
      throw new Error("This time entry no longer exists");
    }
    return entry;
  }

  private requireProject(id: string): Project {
    const project = this.project(id);
    if (!project) {
      throw new Error("This project no longer exists");
    }
    return project;
  }

  private requireSection(id: string): Section {
    const section = this.section(id);
    if (!section) {
      throw new Error("This section no longer exists");
    }
    return section;
  }

  private requireLabel(id: string): Label {
    const label = this.label(id);
    if (!label) {
      throw new Error("This label no longer exists");
    }
    return label;
  }

  private async commit(
    label: string,
    change: Change,
    options?: Pick<WriteOptions, "blobs" | "revision" | "parent">
  ): Promise<void> {
    const undo: Undo = { label, change: inverse(this.state, change), applied: change };
    await this.write(change, options);
    this.rememberUndo(undo);
  }

  rememberUndo(undo: Undo): void {
    this.history.push(undo);
    if (this.history.length > UNDO_LIMIT) {
      this.history.shift();
    }
    this.set({ undo });
  }

  /** The device's connected accounts, including their cached sharing metadata. */
  async deviceAccounts() {
    return (await deviceSnapshot(this.store)).device.accounts;
  }

  /** Device-only credentials and integration state. */
  async deviceSecrets() {
    return (await this.store.loadDevice()).secrets;
  }

  /** Persist projected tasks, their normal account outbox and the device-only link atomically. */
  async applyLinked(tasks: Task[], secrets: DeviceChange["secrets"]): Promise<void> {
    if (!tasks.length) return this.applyRemote({}, { secrets });
    await this.write({ tasks: { put: tasks } }, { secrets });
    const ids = new Set(tasks.map((task) => task.id));
    this.history = this.history.filter(
      ({ change }) =>
        !change.tasks?.put?.some((task) => ids.has(task.id)) &&
        !change.tasks?.delete?.some((id) => ids.has(id))
    );
    if (this.state.undo && !this.history.includes(this.state.undo)) this.dismissUndo();
  }

  private async write(
    change: Change,
    { secrets, move, blobs, revision, parent }: WriteOptions = {}
  ): Promise<void> {
    const before = this.state;
    const after = apply(before, change);
    const input = { before: pick(before), after, change, move };
    const recorded = this.recorder?.record(input);
    const waitForSave = !!blobs?.length || !!parent;
    if (!waitForSave) this.set({ ...after, error: null });
    try {
      const expected = this.expectedRows(before, change);
      if (parent) {
        expected.tasks = { ...expected.tasks, put: [...(expected.tasks?.put ?? []), parent] };
      }
      const device = await this.saveEdit(recorded, input, { expected, secrets, blobs, revision });
      if (waitForSave) this.set({ ...apply(this.state, change), error: null });
      this.clearReplacedUnreadableRows(change);
      this.recorder?.written(device);
    } catch (error) {
      log("error", "web.store.write.failed", { error: message(error) });
      this.set({
        ...(waitForSave ? {} : rollback(this.state, before, change)),
        error: `Could not save: ${message(error)}`,
      });
      throw error;
    }
  }

  private clearReplacedUnreadableRows(change: Change): void {
    for (const [kind, ids] of this.recovery.hidden) {
      for (const row of change[kind]?.put ?? []) {
        ids.delete(row.id);
        if (!ids.size) this.recovery.hidden.delete(kind);
        this.recovery.raw.get(kind)?.delete(row.id);
      }
    }
  }

  private expectedRows(before: Snapshot, change: Change): Change {
    const expected = inverse(before, change);
    for (const [kind, originals] of this.recovery.raw) {
      const rows = expected[kind] as Rows<{ id: string }> | undefined;
      if (!rows) continue;
      const put = (rows.put ?? []).map((row) => originals.get(row.id) ?? row);
      rows.delete = (rows.delete ?? []).filter((id) => {
        const original = originals.get(id);
        if (!original) return true;
        put.push(original);
        return false;
      });
      rows.put = put;
    }
    return expected;
  }

  private async saveEdit(
    recorded: DeviceChange | undefined,
    input: RecordChange,
    { expected, secrets, blobs, revision: expectedRevision }: WriteOptions & { expected?: Change }
  ): Promise<DeviceChange | undefined> {
    if (!recorded?.outbox?.put?.length) {
      const device = secrets ? { ...recorded, secrets } : recorded;
      const saved = await this.store.write(input.change, device, expected, blobs, expectedRevision);
      if (saved === null) throw new Error(CHANGED_DURING_MOVE);
      return device;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const { outbox, revision } = await this.store.readQueue();
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw new Error(CHANGED_DURING_MOVE);
      }
      const draft = this.recorder?.record({ ...input, pending: outbox });
      const device = secrets ? { ...draft, secrets } : draft;
      const stored = await this.store.write(input.change, device, expected, blobs, revision);
      if (stored == null) continue;
      stampEntries(device, stored);
      return device;
    }
    throw new Error("Another tab is still saving changes. Try again shortly.");
  }

  private set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function filesAndTimeFor(snapshot: Snapshot, tasks: Task[]) {
  const ids = new Set(tasks.map((task) => task.id));
  return {
    timeEntries: { put: snapshot.timeEntries.filter((entry) => ids.has(entry.taskId)) },
    attachments: { put: snapshot.attachments.filter((file) => ids.has(file.taskId)) },
  };
}

/** The stored part of the state: every collection, without undo and error. */
export function pick(state: State): Snapshot {
  return {
    projects: state.projects,
    sections: state.sections,
    labels: state.labels,
    tasks: state.tasks,
    filters: state.filters,
    views: state.views,
    settings: state.settings,
    timeEntries: state.timeEntries,
    attachments: state.attachments,
  };
}

/** Reads the project and the rows that belong to that list. */
export function listData(
  data: Pick<Snapshot, "projects" | "sections" | "tasks">,
  id: string
): ListData | undefined {
  const project = data.projects.find((item) => item.id === id);
  if (!project || project.inbox) return;
  return {
    project,
    sections: data.sections.filter((row) => row.projectId === id),
    tasks: data.tasks.filter((row) => row.projectId === id),
  };
}

function matchesList(state: State, expected: ListData): boolean {
  const live = listData(state, expected.project.id);
  return (
    live?.project === expected.project &&
    live.sections.length === expected.sections.length &&
    live.sections.every((row, i) => row === expected.sections[i]) &&
    live.tasks.length === expected.tasks.length &&
    live.tasks.every((row, i) => row === expected.tasks[i])
  );
}

/** Lowercase hexadecimal. */
function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The change that takes `change` back, given the state before it. */
export function inverse(state: Snapshot, change: Change): Change {
  const result: Change = {};
  for (const kind of KINDS) {
    const rows = change[kind] as Rows<Row> | undefined;
    if (!rows) continue;
    const current = new Map((state[kind] as Row[]).map((row) => [row.id, row]));
    const put: Row[] = [];
    const remove: string[] = [];
    const touched = new Set([...(rows.put ?? []).map((row) => row.id), ...(rows.delete ?? [])]);
    for (const id of touched) {
      const before = current.get(id);
      if (before) put.push(before);
      else remove.push(id);
    }
    (result[kind] as Rows<Row>) = { put, delete: remove };
  }
  return result;
}

function rollback(current: Snapshot, before: Snapshot, failed: Change): Snapshot {
  const undo = inverse(before, failed);
  for (const kind of KINDS) {
    const rows = undo[kind] as Rows<Row> | undefined;
    if (!rows) continue;
    const live = new Map((current[kind] as Row[]).map((row) => [row.id, row]));
    const optimistic = new Map(failed[kind]?.put?.map((row) => [row.id, row]));
    const stillOptimistic = (id: string) => live.get(id) === optimistic.get(id);
    rows.put = rows.put?.filter((row) => stillOptimistic(row.id));
    rows.delete = rows.delete?.filter(stillOptimistic);
  }
  return apply(current, undo);
}

/** Applies a change to in-memory lists, keeping them sorted by `order`. */
export function apply(state: Snapshot, change: Change): Snapshot {
  const next = pick({ ...state, undo: null, error: null });
  for (const kind of KINDS) {
    const rows = change[kind] as Rows<Row> | undefined;
    (next[kind] as Row[]) = merge(state[kind] as Row[], rows?.put, rows?.delete);
  }
  return next;
}

function merge<T extends Row | TimeEntry | Attachment>(
  items: T[],
  put?: T[],
  remove?: string[]
): T[] {
  if (!put?.length && !remove?.length) {
    return items;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const id of remove ?? []) {
    byId.delete(id);
  }
  for (const item of put ?? []) {
    byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => position(a) - position(b));
}

/**
 * Where a row sorts: by `order`, a time entry (which has none) by its start, an attachment by
 * when it was added.
 */
function position(row: Row | TimeEntry | Attachment): number {
  if ("startedAt" in row) return row.startedAt;
  if ("sha256" in row) return row.createdAt;
  return row.order;
}
