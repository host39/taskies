import type { listInventoryBodySchema } from "@taskies/contracts";
import { joinShared, type Section, splitShared, type Task } from "@taskies/wasm";
import { openPart, type RecordSnapshotScope } from "@taskies/wasm/crypto";
import {
  type Change,
  type OutboxEntry,
  type Snapshot,
  type SyncMeta,
  syncKey,
} from "@web/store/types";
import type { Groups } from "@web/sync/groups";
import { type ListEvidence, same } from "@web/sync/taskies";
import type { DataKey } from "@web/sync/types";
import { z } from "zod";

export type ListCacheAction =
  { kind: "save" | "repair" | "approve" } | { kind: "apply"; text: string };

type Inventory = z.infer<typeof listInventoryBodySchema>["data"];
type InventoryRow = Inventory["records"][number];
type Cache = {
  account: string;
  list: string;
  group: string;
  cursor: number;
  snapshot: Snapshot;
  metadata: Map<string, number>;
  pending: Map<string, OutboxEntry>;
};
type Result = {
  evidence?: ListEvidence;
  checkpoint?: string;
  records: Change;
  meta: SyncMeta[];
};

const SYNC_FIRST = "Sync this list before saving a verified copy.";
const CHANGED = "The list changed after this copy was verified. Sync the list and review it again.";
const MAX_CHECKPOINT_LENGTH = 1024 * 1024;
const checkpointSchema = z.strictObject({
  version: z.literal(1),
  scope: z.strictObject({
    group: z.uuid(),
    feed: z.string().min(1).max(128),
    boundary: z.string().regex(/^\d{1,20}$/),
  }),
  checkpoint: z.strictObject({
    sealed: z.string().min(1).max(MAX_CHECKPOINT_LENGTH),
    approval: z.strictObject({
      publisher: z.uuid(),
      fingerprint: z.string().length(43),
      position: z.int().nonnegative(),
      signature: z.string().length(86),
    }),
  }),
});

function readApproval(text: string) {
  try {
    if (text.length <= MAX_CHECKPOINT_LENGTH) return checkpointSchema.parse(JSON.parse(text));
  } catch {
    // Invalid text has the same recovery as a missing checkpoint.
  }
  throw new Error("Paste the complete approved checkpoint from the list owner.");
}

function decode(row: InventoryRow, key: DataKey, list: string) {
  return joinShared(row.kind, row.id, list, {
    shared: openPart(key, "shared", row.kind, row.id, row.data.shared) as object,
    own: {},
  });
}

function version(row: InventoryRow): number {
  const seq = Number(row.version);
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(CHANGED);
  return seq;
}

function localRows(snapshot: Snapshot) {
  return {
    projects: new Map(snapshot.projects.map((row) => [row.id, row])),
    sections: new Map(snapshot.sections.map((row) => [row.id, row])),
    tasks: new Map(snapshot.tasks.map((row) => [row.id, row])),
  };
}

function checkInventory(inventory: Inventory, { account, list, group, snapshot, pending }: Cache) {
  const { records } = inventory;
  if (
    inventory.group !== group ||
    inventory.list !== list ||
    !snapshot.projects.some(({ id }) => id === list) ||
    !records.some(({ kind, id }) => kind === "projects" && id === list)
  ) {
    throw new Error(CHANGED);
  }
  const keys = new Set<string>();
  for (const row of records) {
    const id = syncKey(account, row.kind, row.id);
    if (
      pending.has(id) ||
      keys.has(id) ||
      row.data.group !== group ||
      row.data.list !== list ||
      ("own" in row.data && row.data.own !== undefined) ||
      BigInt(row.version) > BigInt(inventory.boundary)
    ) {
      throw new Error(CHANGED);
    }
    keys.add(id);
  }
}

function capture(
  groups: Groups,
  cache: Cache,
  scope: RecordSnapshotScope,
  records: InventoryRow[],
  existing: ListEvidence | undefined
) {
  const { account, list, group, snapshot, metadata } = cache;
  const local = localRows(snapshot);
  const known =
    1 +
    snapshot.sections.filter((row) => row.projectId === list).length +
    snapshot.tasks.filter((row) => row.projectId === list).length;
  if (known !== records.length) throw new Error(SYNC_FIRST);
  for (const row of records) {
    const current = local[row.kind].get(row.id);
    if (!current || metadata.get(syncKey(account, row.kind, row.id)) !== version(row)) {
      throw new Error(SYNC_FIRST);
    }
    const decoded = decode(row, groups.groupKey(group, row.data.shared.kid), list);
    if (!same(splitShared(row.kind, current).shared, decoded)) throw new Error(SYNC_FIRST);
  }
  if (existing && BigInt(scope.boundary) < BigInt(existing.boundary)) throw new Error(CHANGED);
  const sealed = groups.saveRecordSnapshot(scope, existing, records);
  return { ...scope, sealed, kid: groups.key.kid };
}

function recoveryRow(
  cache: Cache,
  local: ReturnType<typeof localRows>,
  row: InventoryRow,
  key: DataKey | undefined
) {
  const id = syncKey(cache.account, row.kind, row.id);
  const seq = version(row);
  if (!key || (cache.metadata.get(id) ?? 0) > seq) throw new Error(CHANGED);
  const decoded = decode(row, key, cache.list);
  const current = local[row.kind].get(row.id);
  if (current) {
    if (!same(splitShared(row.kind, current).shared, decoded)) throw new Error(CHANGED);
    return;
  }
  switch (row.kind) {
    case "sections":
      return { section: decoded as unknown as Section, meta: { id, seq } };
    case "tasks":
      return { task: decoded as unknown as Task, meta: { id, seq } };
    case "projects":
      throw new Error(CHANGED);
  }
}

function restored(cache: Cache, records: InventoryRow[], keys: DataKey[]): Result {
  const local = localRows(cache.snapshot);
  const rows = records.flatMap((row, index) => {
    const restored = recoveryRow(cache, local, row, keys[index]);
    return restored ? [restored] : [];
  });
  const sections = rows.flatMap(({ section }) => (section ? [section] : []));
  const tasks = rows.flatMap(({ task }) => (task ? [task] : []));
  return {
    records: {
      ...(sections.length ? { sections: { put: sections } } : {}),
      ...(tasks.length ? { tasks: { put: tasks } } : {}),
    },
    meta: rows.map(({ meta }) => meta),
  };
}

export async function inspectListCache(
  groups: Groups,
  cache: Cache,
  previous: ListEvidence | undefined,
  action: ListCacheAction
): Promise<Result> {
  const { group } = cache;
  const inventory = await groups.inventory(group);
  checkInventory(inventory, cache);
  const { records, feed, boundary } = inventory;
  const scope = { group, feed, boundary };
  const existing =
    previous?.group === group && previous.feed === feed && previous.kid === groups.key.kid
      ? previous
      : undefined;

  if (action.kind === "save" || action.kind === "approve") {
    const evidence = capture(groups, cache, scope, records, existing);
    const checkpoint =
      action.kind === "approve"
        ? JSON.stringify({
            version: 1,
            scope,
            checkpoint: groups.approveRecordCheckpoint(scope, evidence.sealed),
          })
        : undefined;
    return { evidence, checkpoint, records: {}, meta: [] };
  }

  if (action.kind === "apply") {
    const approved = readApproval(action.text);
    const requested = approved.scope;
    if (
      requested.group !== group ||
      requested.feed !== feed ||
      BigInt(requested.boundary) < BigInt(cache.cursor) ||
      BigInt(requested.boundary) > BigInt(boundary) ||
      (existing && BigInt(requested.boundary) < BigInt(existing.boundary))
    ) {
      throw new Error(CHANGED);
    }
    const verified = await groups.verifyApprovedRecordCheckpoint(
      requested,
      approved.checkpoint,
      records
    );
    return {
      ...restored(cache, records, verified.keys),
      evidence: { ...requested, sealed: verified.sealed, kid: groups.key.kid },
    };
  }

  if (!existing) throw new Error("Save a verified copy of this list before repairing its cache.");
  if (BigInt(boundary) < BigInt(existing.boundary)) throw new Error(CHANGED);
  const keys = groups.verifyRecordRepair(
    { ...scope, boundary: existing.boundary },
    existing.sealed,
    records
  );
  return restored(cache, records, keys);
}
