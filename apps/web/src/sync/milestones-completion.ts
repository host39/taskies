import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { LinkIssue } from "@web/sync/link-status";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

export const milestoneCompletionState = z.object({
  agreed: z.boolean().optional(),
  incoming: z
    .object({
      base: z.int().positive(),
      remoteSequence: z.int().positive(),
      done: z.boolean(),
    })
    .optional(),
  pending: z
    .object({
      base: z.int().positive(),
      localAt: z.int().nullable(),
    })
    .optional(),
});
export type CompletionState = z.infer<typeof milestoneCompletionState>;
export type CompletionSource = "taskies" | "milestones";
export type PendingCompletion = NonNullable<CompletionState["pending"]>;

type Decision =
  | { kind: "settled"; done: boolean }
  | { kind: "remote"; pending: PendingCompletion }
  | { kind: "local"; done: boolean };

export function eligibleMilestonesCompletion(task: Task): boolean {
  return !task.recurrence && !task.links?.some((link) => link.app === "habits");
}

export function decideCompletion(
  state: CompletionState | undefined,
  localAt: number | null,
  remoteDone: boolean,
  sequence: number,
  source?: CompletionSource
): Decision {
  const localDone = localAt !== null;
  if (localDone === remoteDone) return { kind: "settled", done: localDone };
  if (state?.pending && !source) return resume(state.pending, localAt, sequence);
  if (source === "milestones" || (!source && state?.agreed === localDone))
    return { kind: "local", done: remoteDone };
  if (source === "taskies" || (!source && state?.agreed === remoteDone))
    return { kind: "remote", pending: { base: sequence, localAt } };
  throw new LinkIssue("Choose which app’s completion status to keep.");
}

function resume(pending: PendingCompletion, localAt: number | null, sequence: number): Decision {
  if (sequence === pending.base && localAt === pending.localAt) return { kind: "remote", pending };
  throw new LinkIssue("Completion changed during sync. Choose which app’s status to keep.");
}

export function completionPush(
  pair: MilestonesPair,
  row: SyncRecord,
  pending: PendingCompletion
): PeerPush {
  if (
    row.seq !== pending.base ||
    !row.data ||
    typeof row.data !== "object" ||
    Array.isArray(row.data)
  )
    throw new LinkIssue("The Milestones task changed during completion sync.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: { ...row.data, completedAt: pending.localAt },
    completionFor: { server: pair.taskies, id: pair.localId },
  };
}
