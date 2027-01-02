// Drag and drop as data: what each draggable and drop target carries, which targets a drag can
// use, and what a drop does. The drag provider (`components/Drag/DragProvider`) runs the result
// through the workspace.

import type { ProjectPatch, TaskPlacement } from "@taskies/wasm";
import type { Snapshot } from "@web/store/types";
import { dropInSection, dropOnProject, dropOnTask, dropProject, orderNear } from "@web/views/order";

export type DragData =
  | { type: "task"; id: string; label: string }
  | { type: "section"; id: string; projectId: string; label: string }
  | { type: "project"; id: string; label: string; inbox?: boolean }
  | { type: "group"; projectId: string; sectionId: string | null; label: string }
  | { type: "filter"; id: string; label: string; favorite: boolean }
  /** A calendar day (`YYYY-MM-DD`): a task dropped on it moves there. */
  | { type: "day"; date: string; label: string };

export type DragType = DragData["type"];

/** The id dnd-kit knows a draggable or drop target by. */
export function dragId(type: DragType, id: string): string {
  return `${type}:${id}`;
}

/** Whether a drag of `active` may end on `target`. */
export function accepts(active: DragData | undefined, target: DragData | undefined): boolean {
  if (!active || !target) return false;
  if (active.type === "task") return target.type !== "filter";
  if (active.type === "day") return false;
  if (active.type === "section") return target.type === "section";
  if (active.type === "project") return target.type === "project" && !target.inbox;
  if (active.type === "filter") {
    return target.type === "filter" && target.favorite === active.favorite;
  }
  return false;
}

export type Drop =
  | { kind: "task"; id: string; placement: TaskPlacement }
  | { kind: "section"; id: string; order: number }
  | { kind: "project"; id: string; patch: ProjectPatch }
  | { kind: "filter"; id: string; order: number }
  | { kind: "due"; id: string; date: string };

function taskPlacement(
  state: Snapshot,
  id: string,
  target: DragData,
  after: boolean
): TaskPlacement | null {
  switch (target.type) {
    case "task":
      return dropOnTask(state.tasks, id, target.id, after);
    case "section":
      return dropInSection(state.tasks, id, target.projectId, target.id);
    case "group":
      return dropInSection(state.tasks, id, target.projectId, target.sectionId);
    case "project":
      return dropOnProject(state.tasks, id, target.id);
    default:
      return null;
  }
}

/** A task dropped on a calendar day moves there; on its own day nothing happens. */
function dueDrop(state: Snapshot, id: string, date: string): Drop | null {
  const due = state.tasks.find((task) => task.id === id)?.due;
  return due?.date === date ? null : { kind: "due", id, date };
}

/**
 * What dropping `active` on `target` does, or `null` for nothing. `after` is true when the
 * dragged item moved down past the target in the same list.
 */
export function drop(
  state: Snapshot,
  active: DragData,
  target: DragData,
  after: boolean
): Drop | null {
  if (!accepts(active, target)) return null;
  if (active.type === "task" && target.type === "day")
    return dueDrop(state, active.id, target.date);
  if (active.type === "task") {
    const placement = taskPlacement(state, active.id, target, after);
    return placement ? { kind: "task", id: active.id, placement } : null;
  }
  if (active.type === "section" && target.type === "section" && active.id !== target.id) {
    const peers = state.sections.filter((section) => section.projectId === target.projectId);
    return { kind: "section", id: active.id, order: orderNear(peers, active.id, target.id, after) };
  }
  if (active.type === "project" && target.type === "project") {
    const patch = dropProject(state.projects, active.id, target.id, after);
    return patch ? { kind: "project", id: active.id, patch } : null;
  }
  if (active.type === "filter" && target.type === "filter" && active.id !== target.id) {
    const peers = state.filters.filter((filter) => filter.favorite === target.favorite);
    return { kind: "filter", id: active.id, order: orderNear(peers, active.id, target.id, after) };
  }
  return null;
}
