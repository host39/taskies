// Which accounts a local write concerns (`docs/sync.md`, "Client Engine"). The domain decides
// membership (`recordAccounts`); this module only gathers the rows before and after a change
// and turns the answers into outbox entries.

import { listOf, type Members, type Project, type RecordKind, recordAccounts } from "@taskies/wasm";
import {
  type Change,
  KINDS,
  type Kind,
  type OutboxEntry,
  SETTINGS,
  type Settings,
  type Snapshot,
  syncKey,
} from "@web/store/types";

type Row = { id: string };

function members(snapshot: Snapshot, withTasks: boolean): Members {
  const settings = snapshot.settings.find((row) => row.id === SETTINGS) as Settings | undefined;
  return {
    projects: snapshot.projects,
    // Only time entries and attachments look tasks up; leave the list out when none changed.
    tasks: withTasks
      ? snapshot.tasks.map((task) => ({ id: task.id, projectId: task.projectId }))
      : [],
    home: settings?.homeAccount,
  };
}

/** The account of each `[kind, row]`, `null` for a record that is local or missing. */
export function recordAccountIds(
  rows: [Kind, Row | undefined][],
  snapshot: Snapshot
): (string | null)[] {
  const present = rows.flatMap(([kind, row]) =>
    row ? [{ ...row, kind: kind as RecordKind }] : []
  );
  if (!present.length) return rows.map(() => null);
  const answers = recordAccounts(
    present,
    members(
      snapshot,
      rows.some(([kind]) => kind === "timeEntries" || kind === "attachments")
    )
  );
  let next = 0;
  return rows.map(([, row]) => (row ? (answers[next++] ?? null) : null));
}

/**
 * Outbox entries for a change: one per record and account that had it before or has it
 * after, for accounts that exist. A record that moves between accounts gets an entry in both,
 * so the old one deletes it and the new one stores it.
 */
export function outboxEntries(
  before: Snapshot,
  after: Snapshot,
  change: Change,
  accounts: ReadonlyMap<string, ReadonlySet<string> | undefined>,
  version: number,
  at: number,
  pending: ReadonlyMap<string, OutboxEntry>
): OutboxEntry[] {
  if (!accounts.size) return [];
  const touched: [Kind, string][] = [];
  for (const kind of KINDS) {
    const rows = change[kind];
    if (!rows) continue;
    const ids = new Set([...(rows.put ?? []).map((row) => row.id), ...(rows.delete ?? [])]);
    for (const id of ids) touched.push([kind, id]);
  }
  if (!touched.length) return [];
  const indexes = new Map<Snapshot, Map<Kind, Map<string, Row>>>();
  const find = (snapshot: Snapshot, kind: Kind, id: string): Row | undefined => {
    const byKind = indexes.get(snapshot) ?? new Map<Kind, Map<string, Row>>();
    indexes.set(snapshot, byKind);
    let rows = byKind.get(kind);
    if (!rows) {
      rows = new Map((snapshot[kind] as Row[]).map((row) => [row.id, row]));
      byKind.set(kind, rows);
    }
    return rows.get(id);
  };
  const old = recordAccountIds(
    touched.map(([kind, id]) => [kind, find(before, kind, id)]),
    before
  );
  const now = recordAccountIds(
    touched.map(([kind, id]) => [kind, find(after, kind, id)]),
    after
  );
  const entries = new Map<string, OutboxEntry>();
  touched.forEach(([kind, record], index) => {
    const original = find(before, kind, record);
    const was = find(after, kind, record) ? undefined : original;
    const source = old[index];
    const origin = source ? sharedOrigin(accounts.get(source), kind, original) : undefined;
    for (const account of new Set([source, now[index]])) {
      if (!account || !accounts.has(account)) continue;
      const id = syncKey(account, kind, record);
      const previous = pending.get(id);
      const sourceList = previous ? previous.sourceList : account === source ? origin : undefined;
      entries.set(id, {
        id,
        account,
        kind,
        record,
        version,
        at,
        sourceList,
        ...(was ? { was } : {}),
      });
    }
  });
  return [...entries.values()];
}

/** Never expose an encrypted private record's project id to the server. */
export function sharedOrigin(
  joined: ReadonlySet<string> | undefined,
  kind: Kind,
  row: Row | null | undefined
): string | undefined {
  if (!row || !joined?.size) return undefined;
  const list = listOf(kind, row);
  return list && joined.has(list) ? list : undefined;
}

/** The account of each project (sub-projects follow their top-level project). */
export function projectAccounts(projects: Project[]): ReadonlyMap<string, string | null> {
  const known = ownersBySnapshot.get(projects);
  if (known) return known;
  const answers = recordAccounts(
    projects.map((project) => ({ kind: "projects" as const, id: project.id })),
    { projects, tasks: [] }
  );
  const owners = new Map(projects.map((project, index) => [project.id, answers[index] ?? null]));
  ownersBySnapshot.set(projects, owners);
  return owners;
}

const ownersBySnapshot = new WeakMap<Project[], Map<string, string | null>>();
