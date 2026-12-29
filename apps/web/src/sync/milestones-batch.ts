import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { different, sameAccount } from "@web/sync/link-account";
import type { MilestonesBinding, MilestonesPair } from "@web/sync/milestones-pairing";
import { Peer, PeerError, type PeerPush } from "@web/sync/peer";

type Permission = Extract<Awaited<ReturnType<Peer["enabled"]>>, { app: "milestones" }>;
type Checkpoint = NonNullable<MilestonesPair["checked"]>;

function fields(pair: MilestonesPair) {
  return [
    pair.title,
    pair.notes,
    pair.completion,
    pair.planning?.schedule,
    pair.planning?.priority,
  ];
}

export function linkedFields(pair: MilestonesPair) {
  return fields(pair).some((state) => state?.agreed !== undefined);
}

function retry(pair: MilestonesPair) {
  return (
    !!pair.warnings || !!pair.completion?.incoming || fields(pair).some((state) => state?.pending)
  );
}

function permitted(pair: MilestonesPair, allow: Permission) {
  return (
    (!pair.title || allow.titleWrites) &&
    (!pair.notes || allow.notesWrites) &&
    (!pair.planning || allow.planningWrites) &&
    (!pair.completion || (allow.completionWrites && allow.leafCompletionWrites))
  );
}

/** A single scheduled run under the account lock. No task projection or credential survives it. */
export class MilestonesBatch extends Peer {
  private readonly rows = new Map<string, { row: SyncRecord; projectId?: string }>();
  private readonly checkpoints = new Map<string, Checkpoint>();
  permission?: Permission;
  constructor(
    private readonly binding: MilestonesBinding,
    private readonly credential: string,
    readonly active: AbortSignal
  ) {
    super(binding.server, active, undefined, "milestones");
  }
  check(pair: MilestonesBinding, credential?: string) {
    this.active.throwIfAborted();
    if (
      credential !== this.credential ||
      pair.token !== this.binding.token ||
      pair.userId !== this.binding.userId ||
      !sameAccount(pair, this.binding.taskies, this.binding.owner, this.binding.server)
    )
      throw different();
    return this.permission;
  }
  async pull(pairs: MilestonesPair[], projectId?: string) {
    if (!pairs.length) return;
    const ids = new Set(pairs.map((pair) => pair.remoteId));
    let cursor = pairs.reduce(
      (minimum, pair) =>
        Math.min(minimum, pair.checked?.projectId === projectId ? (pair.checked?.cursor ?? 0) : 0),
      Number.MAX_SAFE_INTEGER
    );
    for (let page = 0; page < 200; page++) {
      this.active.throwIfAborted();
      const result = await super.exchange(this.binding.token, cursor, [], undefined, projectId);
      for (const row of result.pull) {
        if (row.kind === "tasks" && ids.has(row.id)) this.rows.set(row.id, { row, projectId });
      }
      cursor = result.cursor;
      if (!result.more) {
        for (const pair of pairs) this.checkpoints.set(pair.localId, { cursor, projectId });
        return;
      }
    }
    throw new PeerError("Milestones returned too many pages to sync.");
  }
  needsFields(pair: MilestonesPair, task?: Task, sequence?: number) {
    const next = this.checkpoints.get(pair.localId);
    if (!next) return false;
    next.sequence = sequence;
    next.updatedAt = task?.updatedAt;
    const before = pair.checked;
    return (
      !task ||
      !sequence ||
      !before ||
      before.sequence !== sequence ||
      before.updatedAt !== task.updatedAt ||
      before.projectId !== next.projectId ||
      retry(pair) ||
      this.rows.has(pair.remoteId) ||
      !this.permission ||
      !permitted(pair, this.permission)
    );
  }
  invalidate(taskId: string) {
    this.rows.delete(taskId);
  }
  checkpoint(pair: MilestonesPair) {
    const next = this.checkpoints.get(pair.localId);
    if (
      !next ||
      (next.cursor === pair.checked?.cursor &&
        next.sequence === pair.checked.sequence &&
        next.updatedAt === pair.checked.updatedAt &&
        next.projectId === pair.checked.projectId)
    )
      return pair;
    return { ...pair, checked: next };
  }
  /** An acknowledgement carries a sequence but no authoritative data.updatedAt.
   * Invalidate before a write, including a lost reply. A following field must
   * read the actual new projection before making an exact-base edit. */
  override async exchange(
    token: string,
    cursor: number,
    push: PeerPush[],
    taskId?: string,
    projectId?: string
  ) {
    if (token !== this.binding.token || !taskId) throw different();
    if (push.length) this.invalidate(taskId);
    const cached = this.rows.get(taskId);
    if (cached && cursor === 0 && cached.projectId === projectId)
      return {
        cursor: cached.row.seq,
        accepted: [],
        rejected: [],
        pull: [cached.row],
        more: false,
      };
    const result = await super.exchange(token, cursor, push, taskId, projectId);
    if (!push.length && result.pull[0]) this.rows.set(taskId, { row: result.pull[0], projectId });
    return result;
  }
}
