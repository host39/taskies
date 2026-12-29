import type { SyncRecord } from "@taskies/contracts";
import { LinkIssue } from "@web/sync/link-status";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import { titleSource } from "@web/sync/milestones-title";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

export function supportsMilestonesNotes(notes: string) {
  return notes.length <= 10_000 && !notes.includes("\0") && !/[\uD800-\uDFFF]/u.test(notes);
}

const draft = z.object({
  source: titleSource,
  value: z.string().refine(supportsMilestonesNotes),
  base: z.int().positive(),
});
export type NotesDraft = z.infer<typeof draft>;
export const notesState = z.object({
  agreed: z.string().refine(supportsMilestonesNotes).optional(),
  pending: draft.optional(),
});

export const unsupportedNotes =
  "Notes stay in their app if they contain invalid text or exceed the shared editor limit.";

export function notesPush(pair: MilestonesPair, row: SyncRecord, draft: NotesDraft): PeerPush {
  if (
    row.seq !== draft.base ||
    !row.data ||
    typeof row.data !== "object" ||
    Array.isArray(row.data)
  )
    throw new LinkIssue("The Milestones task changed during notes sync.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: { ...row.data, notes: draft.value },
    notesFor: { server: pair.taskies, id: pair.localId },
  };
}
