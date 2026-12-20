import type { SyncRecord } from "@taskies/contracts";
import type { MilestonesPair } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import { z } from "zod";

export const titleSource = z.enum(["taskies", "milestones"]);
export type TitleSource = z.infer<typeof titleSource>;

const draft = z.object({ source: titleSource, title: z.string(), base: z.int().positive() });
export type TitleDraft = z.infer<typeof draft>;
export const titleState = z.object({ agreed: z.string().optional(), pending: draft.optional() });
type TitleState = z.infer<typeof titleState>;

type Titles = { taskies: string; milestones: string };
type Bases = { taskies: number; milestones: number };

export function chooseTitle(
  state: TitleState | undefined,
  titles: Titles,
  bases: Bases,
  source?: TitleSource
): TitleDraft | undefined {
  if (titles.taskies === titles.milestones) return;
  if (!source && state?.pending) {
    const pending = state.pending;
    if (pending.title === titles[pending.source] && pending.base === bases[other(pending.source)])
      return pending;
    throw new Error("The task title changed during sync. Choose which app’s title to keep.");
  }
  if (!source) {
    if (titles.taskies === state?.agreed) source = "milestones";
    else if (titles.milestones === state?.agreed) source = "taskies";
    else throw new Error("Choose which app’s task title to keep.");
  }
  return { source, title: titles[source], base: bases[other(source)] };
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
    throw new Error("The Milestones task changed during title sync.");
  return {
    kind: "tasks",
    id: pair.remoteId,
    base: row.seq,
    updatedAt: row.updatedAt,
    data: { ...row.data, title: draft.title },
    titleFor: { server: pair.taskies, id: pair.localId },
  };
}
