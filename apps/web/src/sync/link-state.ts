import { MAX_PUSH, type PushChange, pushChangeSchema, syncRecordSchema } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { applyPage, detached, History, matches, type Selection, taskId } from "@web/sync/habits";
import { type Peer, PeerError, peerBase } from "@web/sync/peer";
import { z } from "zod";

export const connection = z.object({
  server: z.string(),
  owner: z.string().min(1),
  taskies: z.string(),
  userId: z.string().min(1),
  token: z.string().optional(),
  paused: z.boolean(),
  rejected: z.boolean().optional(),
  detached: z.record(z.string(), z.number()).optional(),
  cursor: z.int().nonnegative(),
  rows: z.array(syncRecordSchema),
  pending: z.array(pushChangeSchema),
  selected: z.array(z.object({ habitId: z.string(), taskId: z.string(), projectId: z.string() })),
});
export type Connection = z.infer<typeof connection>;
export type Action = { add: Selection } | { remove: string } | { disconnect: true };

export function restore(value: string): Connection | undefined {
  try {
    const link = connection.parse(JSON.parse(value));
    if (peerBase(link.server) !== link.server || peerBase(link.taskies) !== link.taskies) return;
    new History(link.rows, link.pending);
    return link;
  } catch {
    return;
  }
}

/** Work on an isolated draft. Nothing is published until the final page validates. */
export async function exchange(
  link: Connection,
  peer: Peer,
  token: string,
  changes: PushChange[],
  signal: AbortSignal
) {
  let more = true;
  let conflict = false;
  for (let page = 0; more || changes.length; page++) {
    if (page >= 200) throw new PeerError("Habits returned too many pages.");
    signal.throwIfAborted();
    const batch = changes.splice(0, MAX_PUSH);
    const response = await peer.exchange(token, link.cursor, batch);
    for (const item of response.rejected) {
      if (item.reason !== "invalid") continue;
      if (item.kind !== "completions") throw new PeerError("Habits rejected the link change.");
      link.rejected = true;
    }
    conflict ||= response.rejected.length > 0;
    link.rows = applyPage(link.rows, response, batch);
    link.cursor = response.cursor;
    more = response.more;
  }
  return conflict;
}

export async function references(
  link: Connection,
  peer: Peer,
  token: string,
  action: Action,
  signal: AbortSignal,
  now: number
) {
  const add = "add" in action;
  const items = add
    ? [action.add]
    : link.selected.filter((item) => "disconnect" in action || item.habitId === action.remove);
  for (let retry = 0; retry < 4; retry++) {
    const history = new History(link.rows, []);
    const changes: PushChange[] = [];
    for (const item of items) {
      if (add && history.habits.get(item.habitId)?.archived)
        throw new PeerError("This habit is archived.");
      const delta = history.reference(link, item, add, now);
      if (delta) changes.push(delta);
    }
    if (!changes.length || !(await exchange(link, peer, token, changes, signal))) return;
  }
  throw new PeerError("This habit changed during sync. Try again.");
}

function reciprocal(link: Connection, history: History, item: Selection) {
  return history.habits
    .get(item.habitId)
    ?.links.some(
      (ref) => ref.app === "taskies" && ref.server === link.taskies && ref.id === item.taskId
    );
}

export async function verifyBinding(
  link: Connection,
  tasks: Task[],
  owns: (project: string) => boolean
) {
  for (const task of tasks) {
    if (!task.id.startsWith("habits-") || !owns(task.projectId)) continue;
    for (const ref of task.links ?? []) {
      if (
        ref.app === "habits" &&
        ref.server === link.server &&
        (await taskId(link, ref.id)) !== task.id
      )
        throw new PeerError("A task is linked to a different Habits account.", 403);
    }
  }
}

/** A synced URL is inert. Adopt only IDs derived from both authenticated subjects. */
export async function adopt(link: Connection, tasks: Task[], owns: (project: string) => boolean) {
  const history = new History(link.rows, []);
  const known = new Set(link.selected.map((item) => item.taskId));
  for (const task of tasks) {
    if (known.has(task.id) || !task.id.startsWith("habits-") || !owns(task.projectId)) continue;
    for (const ref of task.links ?? []) {
      if (ref.app !== "habits" || ref.server !== link.server) continue;
      const item = { habitId: ref.id, taskId: task.id, projectId: task.projectId };
      if (reciprocal(link, history, item) && (await taskId(link, ref.id)) === task.id) {
        link.selected.push(item);
        break;
      }
    }
  }
}

/** Only this device's own previously detached task may be explicitly linked again. */
export function attach(link: Connection, task: Task, id: string): Task {
  if (task.links?.some((ref) => matches(ref, link.server, id))) return task;
  if (link.detached?.[task.id] !== task.createdAt || (task.links?.length ?? 0) >= 32)
    throw new PeerError("This task ID is already in use.");
  return { ...task, links: [...(task.links ?? []), { app: "habits", server: link.server, id }] };
}

function projectOne(
  link: Connection,
  history: History,
  item: Selection,
  task: Task | undefined,
  now: number
) {
  if (!reciprocal(link, history, item)) {
    if (!task) return;
    const plain = detached(task, link.server, item.habitId, now);
    link.detached = { ...link.detached, [task.id]: task.createdAt };
    return history.habits.has(item.habitId) ? plain : { ...plain, due: null };
  }
  const next = history.project(link.server, item, task, now);
  if (next) return next;
  if (task && (task.due || task.recurrence))
    return { ...task, due: null, recurrence: null, updatedAt: now };
  return task;
}

function currentTask(task: Task | undefined, link: Connection, item: Selection, adding: boolean) {
  if (!task) return;
  if (adding) return attach(link, task, item.habitId);
  if (task.links?.some((ref) => matches(ref, link.server, item.habitId))) return task;
}

export function project(
  link: Connection,
  lookup: (id: string) => Task | undefined,
  owns: (project: string) => boolean,
  now: number,
  add?: Selection
) {
  const history = new History(link.rows, link.pending);
  const changes: Task[] = [];
  const keep: Selection[] = [];
  for (const item of link.selected) {
    const task = lookup(item.taskId);
    if (task && !owns(task.projectId)) throw new PeerError("This task belongs to another account.");
    const current = currentTask(task, link, item, item === add);
    if (!current && item !== add) continue;
    const next = projectOne(link, history, item, current, now);
    if (next && next !== task) changes.push(next);
    if (next && reciprocal(link, history, item)) keep.push(item);
  }
  link.selected = keep;
  return changes;
}
