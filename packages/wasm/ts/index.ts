// Typed entry point to the Taskies domain compiled to WebAssembly. Call `loadDomain()` once
// before any other function (the web app does it at startup); every function after that is
// synchronous.

import type { Due } from "#generated/Due";
import type { Label } from "#generated/Label";
import type { NewLabel } from "#generated/NewLabel";
import type { NewProject } from "#generated/NewProject";
import type { NewSection } from "#generated/NewSection";
import type { NewTask } from "#generated/NewTask";
import type { Placement } from "#generated/Placement";
import type { Project } from "#generated/Project";
import type { ProjectPatch } from "#generated/ProjectPatch";
import type { Section } from "#generated/Section";
import type { Task } from "#generated/Task";
import type { TaskPatch } from "#generated/TaskPatch";
import init, * as wasm from "#pkg/taskies_wasm.js";

export type {
  Due,
  Label,
  NewLabel,
  NewProject,
  NewSection,
  NewTask,
  Placement,
  Project,
  ProjectPatch,
  Section,
  Task,
  TaskPatch,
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

/** Moves a task with its subtasks. Returns every changed task. */
export function placeTask(tasks: Task[], id: string, target: Placement, now: number): Task[] {
  return wasm.placeTask(tasks, id, defined(target), now);
}

/** Completes a task and its open subtasks. Returns every changed task. */
export function completeTree(tasks: Task[], id: string, now: number): Task[] {
  return wasm.completeTree(tasks, id, now);
}

/** Reopens a task and its completed parents. Returns every changed task. */
export function reopenTree(tasks: Task[], id: string, now: number): Task[] {
  return wasm.reopenTree(tasks, id, now);
}

/** Ids of a task and all its subtasks. */
export function subtree(tasks: Task[], id: string): string[] {
  return wasm.subtree(tasks, id);
}

/** An order value between two neighbours (undefined is the start or end of the list). */
export function orderBetween(before?: number, after?: number): number {
  return wasm.orderBetween(before, after);
}
