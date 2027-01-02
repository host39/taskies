import { type Account, type AccountKind, calendarTitle, type Project, revive } from "@taskies/wasm";
import type { Envelope } from "@taskies/wasm/crypto";
import {
  type Change,
  isEmpty,
  isRemoteInbox,
  KINDS,
  type Kind,
  NEW_OUTBOX_VERSION,
  type OutboxEntry,
  type Rows,
  type Snapshot,
  syncKey,
} from "@web/store/types";
import { recordAccountIds, sharedOrigin } from "@web/sync/outbox";
import { adopt, keepHomeRouting, localSettings } from "@web/sync/replicated-records";
import type { Outgoing, Row } from "@web/sync/types";
import { readableRecord, type reviewStored } from "@web/workspace/recovery";
import { apply } from "@web/workspace/workspace";

export type ReviewedRecords = {
  snapshot: Snapshot;
  revision: number;
  hidden: Map<Kind, Set<string>>;
  hiddenRows: ReturnType<typeof reviewStored>["raw"];
};

export type SavedRun = ReviewedRecords & {
  account: Account;
  secret?: string;
  checkpoint: number;
  pending: Map<string, OutboxEntry>;
  metadata: Map<string, number>;
  attachmentRecords: Map<string, Envelope>;
};

function calendarAccount(kind: AccountKind): boolean {
  return kind === "caldav" || kind === "etesync" || kind === "davx";
}

function repairsCalendarTitle(saved: SavedRun, row: Row): boolean {
  const prior = saved.hiddenRows.get("tasks")?.get(row.id);
  if (!prior || prior.projectId !== row.projectId) return false;
  const { title, updatedAt } = prior;
  if (typeof title !== "string" || typeof updatedAt !== "number") return false;
  if (typeof row.updatedAt !== "number" || row.updatedAt < updatedAt) return false;
  if (saved.pending.has(syncKey(saved.account.id, "tasks", row.id))) return false;
  const displayed = calendarTitle(title);
  return (
    title !== displayed &&
    readableRecord("tasks", { ...prior, title: displayed }) &&
    recordAccountIds([["tasks", prior]], saved.snapshot)[0] === saved.account.id
  );
}

/** Filters by local ownership before using changes to establish the owner of new children. */
export function incomingRecords(
  saved: SavedRun,
  {
    remote,
    changed,
    outgoing,
  }: { remote: Change; changed: (id: string) => boolean; outgoing: Outgoing[] }
) {
  const { account, snapshot, hidden } = saved;
  const change: Change = {};
  let skipped = false;
  let invalidCalendarTasks = false;
  if (isEmpty(remote)) return { change, skipped, invalidCalendarTasks };
  const local = localSettings(snapshot);
  // A winning task edit may refer to a project this device just deleted. Only this
  // account's own captured deletions may establish that ownership for revive().
  const present = new Set(snapshot.projects.map((row) => row.id));
  const deleted = outgoing.flatMap(({ entry, data }) =>
    entry.kind === "projects" &&
    entry.was &&
    data === null &&
    entry.account === account.id &&
    !present.has(entry.record)
      ? [entry.was as Project]
      : []
  );
  let candidate = deleted.length ? apply(snapshot, { projects: { put: deleted } }) : snapshot;
  for (const kind of KINDS) {
    const read = remote[kind] as Rows<Row> | undefined;
    if (!read) continue;
    const rows = kind === "settings" ? keepHomeRouting(read, local, account.id) : read;
    const incomingIds = new Set([...(rows.put ?? []).map(({ id }) => id), ...(rows.delete ?? [])]);
    const existing = (snapshot[kind] as Row[]).filter(({ id }) => incomingIds.has(id));
    const owners = recordAccountIds(
      existing.map((row) => [kind, row]),
      snapshot
    );
    const collisions = new Set(
      existing.filter((_, index) => owners[index] !== account.id).map(({ id }) => id)
    );
    if (collisions.size) skipped = true;
    const keep = (id: string) => !collisions.has(id) && !changed(syncKey(account.id, kind, id));
    const calendarTasks = kind === "tasks" && calendarAccount(account.kind);
    const proposed = (rows.put ?? [])
      .filter((row) => {
        if (!keep(row.id) || isRemoteInbox(kind, row.id, row)) return false;
        if (calendarTasks && !readableRecord(kind, row)) {
          invalidCalendarTasks = true;
          return false;
        }
        if (!hidden.get(kind)?.has(row.id)) return true;
        return calendarTasks && repairsCalendarTitle(saved, row);
      })
      .map((row) => adopt(kind, row, account.id, local));
    // Projects arrive before their descendants. For a project batch, resolve its own nesting.
    const parents =
      kind === "projects"
        ? apply(candidate, { projects: { put: proposed as Snapshot["projects"] } })
        : candidate;
    const destination = recordAccountIds(
      proposed.map((row) => [kind, row]),
      parents
    );
    const localCalendarLabels =
      kind === "labels" && (account.kind === "caldav" || account.kind === "etesync");
    const put = proposed.filter(
      (_, index) => localCalendarLabels || destination[index] === account.id
    );
    if (put.length !== proposed.length) skipped = true;
    const remove = (rows.delete ?? []).filter(
      (id) => keep(id) && !hidden.get(kind)?.has(id) && !isRemoteInbox(kind, id)
    );
    if (put.length || remove.length) {
      (change[kind] as Rows<Row>) = { put, delete: remove };
    }
    // Ownership checks use the accepted parent rows and retain deleted parents until all
    // their child changes have been checked.
    if ((kind === "projects" || kind === "tasks") && put.length) {
      candidate = apply(candidate, { [kind]: { put } } as Change);
    }
  }
  return { change, skipped, invalidCalendarTasks };
}

/**
 * What a run brought in, with what an edit that won over a deletion needs around it
 * (`docs/sync.md`, "Edits That Win Over a Deletion"; the domain's `revive` decides), and the
 * outbox entries that send it to the server again. `revived` are tasks this device edited; a
 * task it deleted comes back in `remote`.
 */
export function repairIncomingRecords(
  saved: SavedRun,
  clock: () => number,
  {
    changes,
    remote,
    revived,
    joined,
    changed,
  }: {
    changes: Outgoing[];
    remote: Change;
    revived: string[];
    joined: ReadonlySet<string>;
    changed: (id: string) => boolean;
  }
): { change: Change; entries: OutboxEntry[] } {
  if (!changes.length && !revived.length && isEmpty(remote)) return { change: remote, entries: [] };
  const account = saved.account.id;
  const before = saved.snapshot;
  const after = apply(before, remote);
  const own = changes.filter(({ entry, data }) => entry.was && data === null);
  const ownTasks = new Map(
    own.flatMap(({ entry }) => (entry.kind === "tasks" ? [[entry.record, entry.version]] : []))
  );
  const lost = <K extends Kind>(kind: K): Snapshot[K] => {
    const removed = new Set(remote[kind]?.delete);
    const kept = new Set((after[kind] as Row[]).map((row) => row.id));
    return [
      ...(before[kind] as Row[]).filter((row) => removed.has(row.id)),
      ...own.flatMap(({ entry }) => {
        if (entry.kind !== kind || !entry.was || kept.has(entry.record)) return [];
        // Of a task's own records, only those deleted together with it.
        const { taskId } = entry.was as { id: string; taskId?: string };
        return !taskId || ownTasks.get(taskId) === entry.version ? [entry.was] : [];
      }),
    ] as Snapshot[K];
  };
  const gone = lost("tasks");
  const projects = lost("projects");
  const sections = lost("sections");
  const back = new Set((remote.tasks?.put ?? []).map((task) => task.id));
  const returned = [...revived, ...[...ownTasks.keys()].filter((id) => back.has(id))].filter(
    (id) => !changed(syncKey(account, "tasks", id))
  );
  if (!gone.length && !projects.length && !sections.length && !returned.length) {
    return { change: remote, entries: [] };
  }
  const now = clock();
  const input = {
    tasks: after.tasks,
    projects: after.projects,
    returned,
    lost: {
      projects,
      sections,
      tasks: gone,
      timeEntries: lost("timeEntries"),
      attachments: lost("attachments"),
    },
  };
  const change: Change = { ...remote };
  const entries: OutboxEntry[] = [];
  const version = NEW_OUTBOX_VERSION;
  for (const [kind, repairs] of Object.entries(revive(input, now)) as [Kind, Row[]][]) {
    const rows = repairs.filter((row) => !changed(syncKey(account, kind, row.id)));
    if (!rows.length) continue;
    const ids = new Set(rows.map((row) => row.id));
    const { put = [], delete: remove = [] } = (remote[kind] ?? {}) as Rows<Row>;
    (change[kind] as Rows<Row>) = {
      put: [...put.filter((row) => !ids.has(row.id)), ...rows],
      delete: remove.filter((id) => !ids.has(id)),
    };
    for (const row of rows) {
      const record = row.id;
      const id = syncKey(account, kind, record);
      const sourceList = sharedOrigin(joined, kind, row);
      entries.push({ id, account, kind, record, version, at: now, sourceList });
    }
  }
  return { change, entries };
}
