// The UI's in-memory model of the user's tasks and projects. It loads everything from the local
// store once, applies every change through the shared domain (WebAssembly), updates memory
// first so the UI reacts at once, and writes the change to the store in one transaction. A
// failed write puts memory back as it was.

import {
  completeTask,
  createInbox,
  createProject,
  createTask,
  type NewTask,
  type Project,
  renameProject,
  reopenTask,
  type Task,
  type TaskPatch,
  updateTask,
} from "@taskies/wasm";
import { log } from "@web/logging";
import type { Change, Snapshot, Store } from "@web/store/types";

export const INBOX = "inbox";

/** How many actions `undo` can take back. */
const UNDO_LIMIT = 50;

export type Undo = {
  /** What the action did, for the undo toast ("Task completed"). */
  label: string;
  change: Change;
};

export type State = {
  projects: Project[];
  tasks: Task[];
  /** The latest action that can be undone, if any. */
  undo: Undo | null;
  /** The latest failed write, shown to the user. */
  error: string | null;
};

export type Clock = () => number;
export type Ids = () => string;

/** Fields a caller may leave out when adding a task. */
export type TaskInput = Partial<NewTask> & { title: string };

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
  private readonly history: Undo[] = [];

  private constructor(
    private readonly store: Store,
    snapshot: Snapshot,
    private readonly now: Clock,
    private readonly id: Ids
  ) {
    this.state = {
      projects: byOrder(snapshot.projects),
      tasks: byOrder(snapshot.tasks),
      undo: null,
      error: null,
    };
  }

  /** Loads the store and creates the Inbox on first run. */
  static async open(
    store: Store,
    now: Clock = Date.now,
    id: Ids = () => crypto.randomUUID()
  ): Promise<Workspace> {
    const snapshot = await store.load();
    if (!snapshot.projects.some((project) => project.inbox)) {
      const inbox = createInbox(INBOX, now());
      await store.write({ putProjects: [inbox] });
      snapshot.projects.push(inbox);
    }
    return new Workspace(store, snapshot, now, id);
  }

  getState = (): State => this.state;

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

  async addTask(input: TaskInput): Promise<Task> {
    const projectId = input.projectId ?? this.inbox().id;
    const siblings = this.state.tasks.filter((task) => task.projectId === projectId);
    const task = createTask(
      {
        projectId,
        title: input.title,
        notes: input.notes ?? "",
        due: input.due ?? null,
        order: input.order ?? nextOrder(siblings),
      },
      this.id(),
      this.now()
    );
    await this.commit(
      { putTasks: [task] },
      { label: "Task added", change: { deleteTasks: [task.id] } }
    );
    return task;
  }

  async updateTask(id: string, patch: TaskPatch): Promise<Task> {
    const before = this.require(id);
    const after = updateTask(before, patch, this.now());
    await this.commit(
      { putTasks: [after] },
      { label: "Task updated", change: { putTasks: [before] } }
    );
    return after;
  }

  /** Completes an open task or reopens a completed one. */
  async toggleTask(id: string): Promise<Task> {
    const before = this.require(id);
    const done = before.completedAt === null;
    const after = done ? completeTask(before, this.now()) : reopenTask(before, this.now());
    await this.commit(
      { putTasks: [after] },
      { label: done ? "Task completed" : "Task reopened", change: { putTasks: [before] } }
    );
    return after;
  }

  async deleteTask(id: string): Promise<void> {
    const before = this.require(id);
    await this.commit(
      { deleteTasks: [id] },
      { label: "Task deleted", change: { putTasks: [before] } }
    );
  }

  async addProject(name: string): Promise<Project> {
    const project = createProject(
      { name, order: nextOrder(this.state.projects) },
      this.id(),
      this.now()
    );
    await this.commit(
      { putProjects: [project] },
      { label: "Project added", change: { deleteProjects: [project.id] } }
    );
    return project;
  }

  async renameProject(id: string, name: string): Promise<Project> {
    const before = this.requireProject(id);
    const after = renameProject(before, name, this.now());
    await this.commit(
      { putProjects: [after] },
      { label: "Project renamed", change: { putProjects: [before] } }
    );
    return after;
  }

  /** Deletes a project and every task in it. The Inbox cannot be deleted. */
  async deleteProject(id: string): Promise<void> {
    const project = this.requireProject(id);
    if (project.inbox) {
      throw new Error("The Inbox cannot be deleted");
    }
    const tasks = this.state.tasks.filter((task) => task.projectId === id);
    await this.commit(
      { deleteProjects: [id], deleteTasks: tasks.map((task) => task.id) },
      { label: "Project deleted", change: { putProjects: [project], putTasks: tasks } }
    );
  }

  /** Takes back the latest action. */
  async undo(): Promise<void> {
    const last = this.history.pop();
    if (!last) {
      return;
    }
    try {
      await this.write(last.change);
    } catch (error) {
      this.history.push(last);
      throw error;
    }
    this.set({ undo: this.history.at(-1) ?? null });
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

  private requireProject(id: string): Project {
    const project = this.project(id);
    if (!project) {
      throw new Error("This project no longer exists");
    }
    return project;
  }

  private async commit(change: Change, undo: Undo): Promise<void> {
    await this.write(change);
    this.history.push(undo);
    if (this.history.length > UNDO_LIMIT) {
      this.history.shift();
    }
    this.set({ undo });
  }

  /** Applies a change to memory, then to the store; reverts memory if the store fails. */
  private async write(change: Change): Promise<void> {
    const before = this.state;
    this.set({ ...apply(before, change), error: null });
    try {
      await this.store.write(change);
    } catch (error) {
      log("error", "web.store.write.failed", { error: message(error) });
      this.set({
        projects: before.projects,
        tasks: before.tasks,
        error: `Could not save: ${message(error)}`,
      });
      throw error;
    }
  }

  private set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** Applies a change to in-memory lists, keeping them sorted by `order`. */
export function apply(
  state: Pick<State, "projects" | "tasks">,
  change: Change
): Pick<State, "projects" | "tasks"> {
  return {
    projects: merge(state.projects, change.putProjects, change.deleteProjects),
    tasks: merge(state.tasks, change.putTasks, change.deleteTasks),
  };
}

function merge<T extends { id: string; order: number }>(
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
  return byOrder([...byId.values()]);
}
