import type { PushChange, SyncRecord } from "@taskies/contracts";
import type { Link, Task } from "@taskies/wasm";
import { milestoneCompletionState } from "@web/sync/milestones-completion";
import { notesState } from "@web/sync/milestones-notes";
import {
  type PlanningProjection,
  planningProjection,
  planningState,
} from "@web/sync/milestones-planning";
import { titleState } from "@web/sync/milestones-title";
import type { Peer } from "@web/sync/peer";
import { z } from "zod";

export const milestonesPairPrefix = "link:milestones:";

const binding = z.object({
  server: z.string(),
  taskies: z.string(),
  owner: z.string().min(1),
  userId: z.string().min(1),
  token: z.string().min(1),
});

const operation = z.enum([
  "sync",
  "title",
  "notes",
  "completion",
  "schedule",
  "priority",
  "recurrence",
  "time",
  "deletion",
]);
export type MilestonesOperation = z.infer<typeof operation>;

const fields = z.object({
  checked: z
    .object({
      cursor: z.int().nonnegative(),
      projectId: z.uuidv7().optional(),
      sequence: z.int().positive().optional(),
      updatedAt: z.int().optional(),
    })
    .optional(),
  warnings: z.partialRecord(operation, z.string().min(1)).optional(),
  localId: z.string().min(1),
  remoteId: z.uuidv7(),
  sequence: z.int().nonnegative(),
  admitted: z.literal(true).optional(),
  pending: z.enum(["add", "remove"]).optional(),
  completion: milestoneCompletionState.optional(),
  recurrenceVersion: z.int().positive().optional(),
  title: titleState.optional(),
  time: z.object({ generation: z.int().positive() }).optional(),
  notes: notesState.optional(),
  planning: planningState.optional(),
  deletion: z.object({ taskies: z.int().positive(), milestones: z.int().positive() }).optional(),
  creation: z.object({ projectId: z.string().min(1), title: z.string().min(1) }).optional(),
  outbound: z
    .object({
      projectId: z.uuidv7(),
      title: z.string().min(1),
      createdAt: z.int().min(0).max(253_402_300_799_999),
    })
    .optional(),
});
const single = binding.extend(fields.shape);
const projectPair = z.object({
  localProjectId: z.string().min(1),
  remoteProjectId: z.uuidv7(),
  remoteTitle: z.string().min(1),
  lastTaskSyncAt: z.int().min(0).max(8_640_000_000_000_000).optional(),
});
const savedBinding = binding.extend({ token: binding.shape.token.nullable() });
const collection = z
  .object({
    version: z.literal(1),
    // A null credential keeps the verified identities and pending changes after expiry.
    binding: savedBinding,
    pairs: z.array(fields),
    project: projectPair.optional(),
  })
  .refine(
    ({ pairs, project }) =>
      (pairs.length > 0 || !!project) &&
      (!pairs.some((pair) => pair.admitted) || !!project) &&
      new Set(pairs.map(({ localId }) => localId)).size === pairs.length &&
      new Set(pairs.map(({ remoteId }) => remoteId)).size === pairs.length
  );

export type MilestonesBinding = z.infer<typeof binding>;
export type MilestonesPair = z.infer<typeof single>;
export type MilestonesProjectPair = z.infer<typeof projectPair>;
export type MilestonesLinkState = {
  binding: MilestonesBinding;
  pairs: MilestonesPair[];
  project?: MilestonesProjectPair;
};

export function restoreMilestonesLink(
  secret: string,
  canonical: (value: string) => string
): MilestonesLinkState | undefined {
  try {
    const link = expandMilestonesLink(collection.parse(JSON.parse(secret)));
    const { server, taskies } = link.binding;
    if (canonical(server) === server && canonical(taskies) === taskies) return link;
  } catch {
    return;
  }
}

function expandMilestonesLink(saved: z.infer<typeof collection>): MilestonesLinkState {
  const binding = { ...saved.binding, token: saved.binding.token ?? "" };
  return {
    binding,
    pairs: saved.pairs.map((pair) => ({ ...binding, ...pair })),
    project: saved.project,
  };
}

export function storeMilestonesLink(link: MilestonesLinkState) {
  return JSON.stringify({
    version: 1,
    binding: savedBinding.parse({ ...link.binding, token: link.binding.token || null }),
    pairs: link.pairs.map((pair) => fields.parse(pair)),
    project: link.project,
  });
}

const details = z.object({
  title: z.string(),
  notes: z.string(),
  completedAt: z.int().nullable().optional(),
  links: z.array(z.object({ app: z.string(), server: z.string(), id: z.string() })).max(32),
});
export type MilestonesDetails = Pick<z.infer<typeof details>, "title" | "notes" | "completedAt"> & {
  planning?: PlanningProjection;
};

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

/** Keep the UUIDv7 layout and identity tuple in step with the Milestones connector. */
export async function milestoneCreationId(
  binding: { taskies: string; owner: string; userId: string },
  taskId: string,
  createdAt: number
) {
  const identity = JSON.stringify([
    binding.userId,
    binding.owner,
    binding.taskies,
    "tasks",
    taskId,
  ]);
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity))
  );
  const bytes = new Uint8Array(16);
  const time = new DataView(new ArrayBuffer(8));
  time.setBigUint64(0, BigInt(createdAt));
  bytes.set(new Uint8Array(time.buffer, 2), 0);
  bytes.set(hash.subarray(0, 10), 6);
  bytes[6] = (bytes[6] & 15) | 112;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export async function readPairedTask(
  peer: Pick<Peer, "exchange">,
  pair: Pick<MilestonesPair, "token" | "remoteId">,
  projectId?: string
) {
  const response = projectId
    ? await peer.exchange(pair.token, 0, [], pair.remoteId, projectId)
    : await peer.exchange(pair.token, 0, [], pair.remoteId);
  return response.pull[0];
}

function withPlanning(details: MilestonesDetails, data: unknown): MilestonesDetails {
  const planning = planningProjection.safeParse(data);
  return planning.success ? { ...details, planning: planning.data } : details;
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
  const detail = withPlanning(
    completedAt === undefined ? { title, notes } : { title, notes, completedAt },
    row.data
  );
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
