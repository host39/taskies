import type { SyncRecord } from "@taskies/contracts";
import { LinkIssue } from "@web/sync/link-status";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

export const titleSource = z.enum(["taskies", "milestones"]);
export type TitleSource = z.infer<typeof titleSource>;

const draft = z.object({ source: titleSource, title: z.string(), base: z.int().positive() });
export type TitleDraft = z.infer<typeof draft>;
export const titleState = z.object({ agreed: z.string().optional(), pending: draft.optional() });
type TitleState = z.infer<typeof titleState>;

type Texts = { taskies: string; milestones: string };
type Bases = { taskies: number; milestones: number };

export function chooseTitle(
  state: TitleState | undefined,
  titles: Texts,
  bases: Bases,
  source?: TitleSource
): TitleDraft | undefined {
  const pending = state?.pending;
  const draft = chooseLinkedText(
    pending && { ...pending, value: pending.title },
    state?.agreed,
    titles,
    bases,
    "title",
    source
  );
  return draft && { source: draft.source, title: draft.value, base: draft.base };
}

export function chooseLinkedText(
  pending: { source: TitleSource; value: string; base: number } | undefined,
  agreed: string | undefined,
  values: Texts,
  bases: Bases,
  field: "title" | "notes",
  source?: TitleSource
) {
  if (values.taskies === values.milestones) return;
  if (!source && pending) {
    if (pending.value === values[pending.source] && pending.base === bases[other(pending.source)])
      return pending;
    throw new LinkIssue(
      `The task ${field} changed during sync. Choose which app’s ${field} to keep.`
    );
  }
  if (!source) {
    if (values.taskies === agreed) source = "milestones";
    else if (values.milestones === agreed) source = "taskies";
    else throw new LinkIssue(`Choose which app’s task ${field} to keep.`);
  }
  return { source, value: values[source], base: bases[other(source)] };
}

function other(source: TitleSource): TitleSource {
  return source === "taskies" ? "milestones" : "taskies";
}

export function titlePush(pair: MilestonesPair, row: SyncRecord, draft: TitleDraft): PeerPush {
  if (
    row.seq !== draft.base ||
    !row.data ||
    typeof row.data !== "object" ||
    Array.isArray(row.data)
  )
    throw new LinkIssue("The Milestones task changed during title sync.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: { ...row.data, title: draft.title },
    titleFor: { server: pair.taskies, id: pair.localId },
  };
}
