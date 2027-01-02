import { listOf } from "@taskies/wasm";
import { INBOX, isRemoteInbox, KINDS, type Kind, syncKey } from "@web/store/types";
import { recordAccountIds } from "@web/sync/outbox";
import type { Row, RunInput } from "@web/sync/types";

type RecordRef = [Kind, string];
export type RestoreCandidate = { kind: Kind; row: Row; dependencies: string[] };

export function joinedRestoreRecords(
  { account, snapshot }: RunInput,
  joined: ReadonlySet<string>
): Set<string> {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of snapshot.projects) {
    if (!parentId) continue;
    const nested = children.get(parentId) ?? [];
    nested.push(id);
    children.set(parentId, nested);
  }
  const lists = new Set(joined);
  for (const list of lists) {
    for (const child of children.get(list) ?? []) lists.add(child);
  }
  const keys = new Set<string>();
  for (const kind of ["projects", "sections", "tasks"] as const) {
    for (const row of snapshot[kind]) {
      const list = listOf(kind, row);
      if (list && lists.has(list)) keys.add(syncKey(account.id, kind, row.id));
    }
  }
  return keys;
}

function parents(kind: Kind, row: Row): RecordRef[] {
  const refs: RecordRef[] = [];
  const list = listOf(kind, row);
  if (kind !== "projects" && list && list !== INBOX) refs.push(["projects", list]);
  if (kind === "tasks" && typeof row.sectionId === "string" && row.sectionId)
    refs.push(["sections", row.sectionId]);
  if ((kind === "projects" || kind === "tasks") && typeof row.parentId === "string" && row.parentId)
    refs.push([kind, row.parentId]);
  if (
    (kind === "timeEntries" || kind === "attachments") &&
    typeof row.taskId === "string" &&
    row.taskId
  )
    refs.push(["tasks", row.taskId]);
  return refs;
}

export function missingAfterRestore(
  input: RunInput,
  joined: ReadonlySet<string>,
  observed: ReadonlyMap<string, boolean>,
  readable: ReadonlySet<string>
): RestoreCandidate[][] {
  const { account, changes, meta, snapshot, stillRestorable } = input;
  const pending = new Set(changes.map(({ entry }) => entry.id));
  const rows = KINDS.flatMap((kind): [Kind, Row][] =>
    (snapshot[kind] as Row[]).map((row) => [kind, row])
  );
  const owners = recordAccountIds(rows, snapshot);
  const candidates = new Map<string, RestoreCandidate>();
  const external = joinedRestoreRecords(input, joined);
  for (const [index, [kind, row]] of rows.entries()) {
    const key = syncKey(account.id, kind, row.id);
    if (
      owners[index] === account.id &&
      (meta.get(key) ?? 0) > 0 &&
      !observed.has(key) &&
      !pending.has(key) &&
      !isRemoteInbox(kind, row.id, row) &&
      !external.has(key) &&
      (stillRestorable?.(kind, row) ?? true)
    ) {
      candidates.set(key, {
        kind,
        row,
        dependencies: parents(kind, row).map(([parentKind, id]) =>
          syncKey(account.id, parentKind, id)
        ),
      });
    }
  }

  const available = (key: string) =>
    observed.get(key) === true && readable.has(key) && !external.has(key);
  return byDependency(candidates, available);
}

function byDependency(
  candidates: ReadonlyMap<string, RestoreCandidate>,
  available: (key: string) => boolean
): RestoreCandidate[][] {
  const remaining = new Map<string, number>();
  const children = new Map<string, string[]>();
  let ready: string[] = [];
  for (const [key, row] of candidates) {
    const needed = row.dependencies.filter((parent) => !available(parent));
    if (needed.some((parent) => !candidates.has(parent))) continue;
    remaining.set(key, needed.length);
    if (!needed.length) ready.push(key);
    for (const parent of needed) {
      const siblings = children.get(parent) ?? [];
      siblings.push(key);
      children.set(parent, siblings);
    }
  }
  const levels: RestoreCandidate[][] = [];
  while (ready.length) {
    const next: string[] = [];
    const rows: RestoreCandidate[] = [];
    for (const key of ready) {
      const row = candidates.get(key);
      if (row) rows.push(row);
      for (const child of children.get(key) ?? []) {
        const count = (remaining.get(child) ?? 0) - 1;
        remaining.set(child, count);
        if (count === 0) next.push(child);
      }
    }
    levels.push(rows);
    ready = next;
  }
  return levels;
}
