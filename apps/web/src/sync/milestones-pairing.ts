import type { PushChange, SyncRecord } from "@taskies/contracts";
import type { Link, Task } from "@taskies/wasm";
import { milestoneCompletionState } from "@web/sync/milestones-completion";
import { titleState } from "@web/sync/milestones-title";
import type { Peer } from "@web/sync/peer";
import { z } from "zod";

export const milestonesPairPrefix = "link:milestones:";

const state = z.object({
  server: z.string(),
  taskies: z.string(),
  owner: z.string().min(1),
  userId: z.string().min(1),
  localId: z.string().min(1),
  remoteId: z.uuidv7(),
  token: z.string().min(1),
  sequence: z.int().nonnegative(),
  pending: z.enum(["add", "remove"]).optional(),
  completion: milestoneCompletionState.optional(),
  recurrenceVersion: z.int().positive().optional(),
  title: titleState.optional(),
  creation: z.object({ projectId: z.string().min(1), title: z.string().min(1) }).optional(),
});
export type MilestonesPair = z.infer<typeof state>;

export function restoreMilestonesPair(
  secret: string,
  canonical: (value: string) => string
): MilestonesPair | undefined {
  try {
    const parsed = state.parse(JSON.parse(secret));
    if (canonical(parsed.server) === parsed.server && canonical(parsed.taskies) === parsed.taskies)
      return parsed;
  } catch {
    return;
  }
}

const details = z.object({
  title: z.string(),
  notes: z.string(),
  completedAt: z.int().nullable().optional(),
  links: z.array(z.object({ app: z.string(), server: z.string(), id: z.string() })).max(32),
});
export type MilestonesDetails = Pick<z.infer<typeof details>, "title" | "notes" | "completedAt">;

export function linkedToHabits(data: unknown) {
  const parsed = details.safeParse(data);
  return parsed.success && parsed.data.links.some((link) => link.app === "habits");
}

function same(left: { app: string; server: string; id: string }, right: Link) {
  return left.app === right.app && left.server === right.server && left.id === right.id;
}

export function reflectLocal(task: Task, pair: MilestonesPair, active: boolean): Task {
  const reference: Link = { app: "milestones", server: pair.server, id: pair.remoteId };
  const links = task.links ?? [];
  const present = links.some((item) => same(item, reference));
  if (present === active) return task;
  if (active && links.length >= 32) throw new Error("This Taskies task has too many links.");
  return {
    ...task,
    links: active ? [...links, reference] : links.filter((item) => !same(item, reference)),
  };
}

export async function createdTaskId(
  binding: { owner: string; server: string; userId: string },
  id: string
) {
  const key = JSON.stringify([binding.owner, binding.server, binding.userId, "tasks", id]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `milestones-${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function readPairedTask(
  peer: Pick<Peer, "exchange">,
  pair: Pick<MilestonesPair, "token" | "remoteId">
) {
  const response = await peer.exchange(pair.token, 0, [], pair.remoteId);
  return response.pull[0];
}

export function reciprocalChange(
  pair: MilestonesPair,
  row: SyncRecord | undefined
): { detail: MilestonesDetails | undefined; change?: PushChange } {
  if (!row?.data) return { detail: undefined };
  const parsed = details.safeParse(row.data);
  if (!parsed.success) throw new Error("Milestones returned invalid task details.");
  const { title, notes, links, completedAt } = parsed.data;
  const reference: Link = { app: "taskies", server: pair.taskies, id: pair.localId };
  const present = links.some((link) => same(link, reference));
  const detail = completedAt === undefined ? { title, notes } : { title, notes, completedAt };
  if (pair.pending === undefined) return { detail: present ? detail : undefined };
  const adding = pair.pending === "add";
  if (present === adding) return { detail };
  if (pair.sequence !== row.seq)
    throw new Error("The Milestones task changed during linking. Review it before trying again.");
  if (adding && links.length >= 32) throw new Error("This Milestones task has too many links.");
  if (adding && links.some((link) => link.app === "taskies" && link.server === pair.taskies))
    throw new Error("This Milestones task already links to a different task on this server.");
  return {
    detail,
    change: {
      kind: "tasks",
      id: pair.remoteId,
      base: row.seq,
      updatedAt: row.updatedAt,
      data: {
        ...(typeof row.data === "object" && !Array.isArray(row.data) ? row.data : {}),
        links: adding ? [...links, reference] : links.filter((link) => !same(link, reference)),
      },
    },
  };
}
