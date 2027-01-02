import { checkSyncRecord } from "@taskies/wasm";
import { same } from "@web/store/json";
import { type Change, KINDS, type Kind, type Rows, type Snapshot } from "@web/store/types";

type RecordRow = Record<string, unknown> & { id: string; updatedAt?: number };

export class UndoConflict extends Error {
  constructor() {
    super("Could not undo this action because one of its records changed elsewhere.");
  }
}

function restoreFields(
  kind: Kind,
  before: RecordRow,
  after: RecordRow,
  live: RecordRow,
  now: number
): RecordRow {
  if (same(after, live)) return before;
  if (!same(live.createdAt, after.createdAt)) throw new UndoConflict();
  const next = { ...live };
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (field === "updatedAt" || same(before[field], after[field])) continue;
    if (!same(live[field], after[field])) throw new UndoConflict();
    if (field in before) next[field] = before[field];
    else delete next[field];
  }
  if (typeof live.updatedAt === "number") next.updatedAt = Math.max(now, live.updatedAt + 1);
  try {
    checkSyncRecord(kind, next, next.id);
  } catch {
    throw new UndoConflict();
  }
  return next;
}

export function prepareUndo(
  snapshot: Snapshot,
  inverse: Change,
  applied: Change,
  now: number
): Change {
  const change: Change = {};
  for (const kind of KINDS) {
    const rows = inverse[kind] as Rows<RecordRow> | undefined;
    if (!rows) continue;
    const after = new Map(
      (applied[kind]?.put as RecordRow[] | undefined)?.map((row) => [row.id, row])
    );
    const live = new Map((snapshot[kind] as RecordRow[]).map((row) => [row.id, row]));
    const put = (rows.put ?? []).map((before) => {
      const expected = after.get(before.id);
      const current = live.get(before.id);
      if (!expected && !current) return before;
      if (!expected || !current) throw new UndoConflict();
      return restoreFields(kind, before, expected, current, now);
    });
    const remove = (rows.delete ?? []).filter((id) => {
      const current = live.get(id);
      if (!current) return false;
      if (!same(current, after.get(id))) throw new UndoConflict();
      return true;
    });
    (change[kind] as Rows<RecordRow>) = { put, delete: remove };
  }
  return change;
}
