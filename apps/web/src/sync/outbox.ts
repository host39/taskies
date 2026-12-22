// Which accounts a local write concerns (`docs/sync.md`, "Client Engine"). The domain decides
// membership (`recordAccounts`); this module only gathers the rows before and after a change
// and turns the answers into outbox entries.

import { type Members, type Project, type RecordKind, recordAccounts } from "@taskies/wasm";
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
export function accountsFor(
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
  accounts: ReadonlySet<string>,
  version: number,
  at: number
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
  const old = accountsFor(
    touched.map(([kind, id]) => [kind, find(before, kind, id)]),
    before
  );
  const now = accountsFor(
    touched.map(([kind, id]) => [kind, find(after, kind, id)]),
    after
  );
  const entries = new Map<string, OutboxEntry>();
  touched.forEach(([kind, record], index) => {
    for (const account of [old[index], now[index]]) {
      if (!account || !accounts.has(account)) continue;
      const id = syncKey(account, kind, record);
      const was = find(after, kind, record) ? undefined : find(before, kind, record);
      entries.set(id, { id, account, kind, record, version, at, ...(was ? { was } : {}) });
    }
  });
  return [...entries.values()];
}

/** The account of each project (sub-projects follow their top-level project). */
export function projectAccounts(projects: Project[]): Map<string, string | null> {
  const answers = recordAccounts(
    projects.map((project) => ({ kind: "projects" as const, id: project.id })),
    { projects, tasks: [] }
  );
  return new Map(projects.map((project, index) => [project.id, answers[index] ?? null]));
}
