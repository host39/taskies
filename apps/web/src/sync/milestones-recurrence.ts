import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { LinkIssue } from "@web/sync/link-status";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

const summary = z.object({
  id: z.uuid(),
  version: z.int().positive(),
  nextOccurrence: z.object({ date: z.iso.date() }).nullable(),
  lastCompletedAt: z.int().nonnegative().nullable(),
  total: z.int().nonnegative(),
});
export const occurrence = z.object({ seq: z.int().positive(), summary: summary.nullable() });
export type Occurrence = z.infer<typeof occurrence>;

export const occurrenceEdit = z.object({
  id: z.uuid(),
  base: z.int().positive(),
  local: z.string().optional(),
  undo: z.uuid().optional(),
});
export type OccurrenceEdit = z.infer<typeof occurrenceEdit>;
export const pendingOccurrence = z.object({
  owner: z.string(),
  task: z.string(),
  edit: occurrenceEdit,
});

export function recurringLink(task: Task) {
  return (
    !!task.recurrence &&
    !!task.links?.some((link) => link.app === "milestones") &&
    !task.links.some((link) => link.app === "habits")
  );
}

export function recurrencePush(
  pair: MilestonesPair,
  row: SyncRecord,
  accepted: NonNullable<Occurrence["summary"]>
): PeerPush {
  if (!row.data || typeof row.data !== "object" || Array.isArray(row.data))
    throw new LinkIssue("This Milestones task is unavailable.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: {
      ...row.data,
      recurrenceSummary: { ...accepted, nextOccurrence: accepted.nextOccurrence?.date ?? null },
    },
    completionFor: { server: pair.taskies, id: pair.localId },
  };
}
