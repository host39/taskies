import {
  pairedPlanningFieldsSchema,
  planningDateSchema,
  type SyncRecord,
} from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { LinkIssue } from "@web/sync/link-status";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import { type TitleSource, titleSource } from "@web/sync/milestones-title";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

type PlanningValue = z.infer<typeof pairedPlanningFieldsSchema>;
export type PlanningField = PlanningValue["field"];

const draft = z.object({
  source: titleSource,
  base: z.int().positive(),
  value: pairedPlanningFieldsSchema,
});
export type PlanningDraft = z.infer<typeof draft>;
const fieldState = z.object({
  agreed: pairedPlanningFieldsSchema.optional(),
  pending: draft.optional(),
});
type FieldState = z.infer<typeof fieldState>;
export const planningState = z.object({
  schedule: fieldState.optional(),
  priority: fieldState.optional(),
});
const date = z.object({ date: planningDateSchema, time: z.null() }).nullable();
export const planningProjection = z.object({
  start: date,
  due: date,
  priority: z.int().min(1).max(4),
});
export type PlanningProjection = z.infer<typeof planningProjection>;

type PlanningValues = { taskies: PlanningValue; milestones: PlanningValue };
type PlanningInput =
  { values: PlanningValues; unsupported?: never } | { unsupported: string; values?: never };

export function planningInput(
  field: PlanningField,
  task: Task,
  peer?: PlanningProjection
): PlanningInput {
  if (field === "priority") return priorityInput(task.priority, peer?.priority);
  if (task.recurrence || task.start?.time || task.due?.time)
    return { unsupported: "Timed or recurring dates stay in Taskies." };
  const start = task.start?.date ?? null;
  const due = task.due?.date ?? null;
  if (start && due && start > due)
    return { unsupported: "Set the Taskies start date on or before its due date." };
  if (!peer) return { unsupported: "Refresh to read the Milestones dates." };
  return {
    values: {
      taskies: { field, start, due },
      milestones: { field, start: peer.start?.date ?? null, due: peer.due?.date ?? null },
    },
  };
}

function priorityInput(local: number, remote?: number): PlanningInput {
  if (!mappedPriority(local)) return { unsupported: "No Priority stays in Taskies." };
  if (remote === undefined) return { unsupported: "Refresh to read the Milestones priority." };
  if (!mappedPriority(remote)) return { unsupported: "Low priority stays in Milestones." };
  return {
    values: {
      taskies: { field: "priority", priority: local },
      milestones: { field: "priority", priority: remote },
    },
  };
}

function mappedPriority(value: number): value is 1 | 2 | 3 {
  return value === 1 || value === 2 || value === 3;
}

export function samePlanning(a: PlanningValue, b: PlanningValue | undefined) {
  if (a.field === "priority" && b?.field === "priority") return a.priority === b.priority;
  return (
    a.field === "schedule" && b?.field === "schedule" && a.start === b.start && a.due === b.due
  );
}

export function needsPlanningChoice(input: PlanningInput, state?: FieldState) {
  if (!input.values) return false;
  const { taskies, milestones } = input.values;
  return (
    !samePlanning(taskies, milestones) &&
    (!!state?.pending ||
      (!samePlanning(taskies, state?.agreed) && !samePlanning(milestones, state?.agreed)))
  );
}

export function planningView(
  field: PlanningField,
  task: Task,
  peer: PlanningProjection | undefined,
  state: FieldState | undefined
) {
  const input = planningInput(field, task, peer);
  return { unsupported: input.unsupported, choice: needsPlanningChoice(input, state) };
}

export function choosePlanning(
  state: FieldState | undefined,
  values: PlanningValues,
  bases: { taskies: number; milestones: number },
  source?: TitleSource
): PlanningDraft | undefined {
  if (samePlanning(values.taskies, values.milestones)) return;
  if (!source && state?.pending) {
    const pending = state.pending;
    if (
      samePlanning(values[pending.source], pending.value) &&
      bases[other(pending.source)] === pending.base
    )
      return pending;
    throw new LinkIssue("Planning changed during sync. Choose which app’s values to keep.");
  }
  if (!source) {
    if (samePlanning(values.taskies, state?.agreed)) source = "milestones";
    else if (samePlanning(values.milestones, state?.agreed)) source = "taskies";
    else throw new LinkIssue("Choose which app’s planning values to keep.");
  }
  return { source, value: values[source], base: bases[other(source)] };
}

function other(source: TitleSource): TitleSource {
  return source === "taskies" ? "milestones" : "taskies";
}

export function planningProjectionPatch(value: PlanningValue): Partial<PlanningProjection> {
  if (value.field === "priority") return { priority: value.priority };
  return {
    start: value.start ? { date: value.start, time: null } : null,
    due: value.due ? { date: value.due, time: null } : null,
  };
}

export function planningPush(
  pair: MilestonesPair,
  row: SyncRecord,
  draft: PlanningDraft
): PeerPush {
  if (
    row.seq !== draft.base ||
    !row.data ||
    typeof row.data !== "object" ||
    Array.isArray(row.data)
  )
    throw new LinkIssue("The Milestones task changed during planning sync.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: { ...row.data, ...planningProjectionPatch(draft.value) },
    planningFor: { server: pair.taskies, id: pair.localId, field: draft.value.field },
  };
}
