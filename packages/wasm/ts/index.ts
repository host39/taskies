// Typed entry point to the Taskies domain compiled to WebAssembly. Call `loadDomain()` once
// before any other function (the web app does it at startup); every function after that is
// synchronous.

import type { Due } from "#generated/Due";
import type { NewProject } from "#generated/NewProject";
import type { NewTask } from "#generated/NewTask";
import type { Project } from "#generated/Project";
import type { Task } from "#generated/Task";
import type { TaskPatch } from "#generated/TaskPatch";
import init, * as wasm from "#pkg/taskies_wasm.js";

export type { Due, NewProject, NewTask, Project, Task, TaskPatch };

/** What `loadDomain` accepts: nothing in the browser, or the module's bytes in tests. */
export type WasmSource = Parameters<typeof init>[0];

let loading: Promise<unknown> | undefined;

export function loadDomain(source?: WasmSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

export function createTask(input: NewTask, id: string, now: number): Task {
  return wasm.createTask(input, id, now);
}

export function updateTask(task: Task, patch: TaskPatch, now: number): Task {
  return wasm.updateTask(task, patch, now);
}

export function completeTask(task: Task, now: number): Task {
  return wasm.completeTask(task, now);
}

export function reopenTask(task: Task, now: number): Task {
  return wasm.reopenTask(task, now);
}

export function createProject(input: NewProject, id: string, now: number): Project {
  return wasm.createProject(input, id, now);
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
