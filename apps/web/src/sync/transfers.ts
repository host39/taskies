import type { Account, Attachment } from "@taskies/wasm";
import { type Change, type ProjectMove, type Snapshot, syncKey } from "@web/store/types";
import { digest } from "@web/sync/digest";
import { recordAccountIds } from "@web/sync/outbox";
import { readState, same } from "@web/sync/taskies";
import type { Adapter, Outgoing, Row, RunInput, RunOutput } from "@web/sync/types";

type Side = { adapter: Adapter; input: RunInput };
type TransferRow = ProjectMove["rows"][number];

export function canVerify(account: Account): boolean {
  return account.kind === "taskies" || account.kind === "webdav";
}

function usable(output: RunOutput): boolean {
  return !output.locked && !output.formChanged && !output.incomplete && !output.warnings.length;
}

async function read({ adapter, input }: Side): Promise<RunOutput> {
  const account = input.account;
  const state =
    account.kind === "taskies" ? { ...readState(account.state), cursor: 0 } : account.state;
  const output = await adapter.run(
    { ...input, account: { ...account, state }, changes: [], meta: new Map() },
    () => false
  );
  if (!usable(output)) throw new Error("The project could not be verified. Both copies were kept.");
  return output;
}

function index(records: Change) {
  const tables = new Map<string, Map<string, Row>>();
  return (kind: TransferRow["kind"], id: string) => {
    let table = tables.get(kind);
    if (!table) {
      table = new Map((records[kind]?.put ?? []).map((row) => [row.id, row as Row]));
      tables.set(kind, table);
    }
    return table.get(id);
  };
}

function belongs(move: ProjectMove, snapshot: Snapshot, side: "original" | "copy") {
  const indexes = new Map<string, Map<string, Row>>();
  const rows = move.rows.map((row): [TransferRow["kind"], Row | undefined] => {
    let table = indexes.get(row.kind);
    if (!table) {
      table = new Map(snapshot[row.kind].map((item) => [item.id, item as Row]));
      indexes.set(row.kind, table);
    }
    return [row.kind, table.get(row[side])];
  });
  const expected = side === "original" ? move.source : move.destination;
  return recordAccountIds(rows, snapshot).every((owner) => owner === expected);
}

async function copied(move: ProjectMove, target: Side): Promise<boolean> {
  const output = await read(target);
  const remote = index(output.remote);
  const attachmentRecords = new Map(
    output.meta.map(({ id, attachmentRecord }) => [id, attachmentRecord])
  );
  for (const { kind, copy, expected } of move.rows) {
    const row = remote(kind, copy);
    if (!row || !same(row, expected)) return false;
    if (kind !== "attachments") continue;
    const { account, key, secret } = target.input;
    const attachment = row as Attachment;
    const attachmentRecord = attachmentRecords.get(syncKey(account.id, "attachments", copy));
    const file = await target.adapter.files?.download({
      account,
      key,
      secret,
      attachment,
      attachmentRecord,
    });
    if (
      !file ||
      file.size !== attachment.size ||
      (await digest(file)) !== attachment.sha256.toLowerCase()
    )
      return false;
  }
  return true;
}

/** An added child is also an edit to the source, even if the project's own revision didn't change. */
function added(move: ProjectMove, records: Change): boolean {
  const ids = (kind: TransferRow["kind"]) =>
    new Set(move.rows.filter((row) => row.kind === kind).map((row) => row.original));
  const projects = ids("projects");
  const tasks = ids("tasks");
  const sections = ids("sections");
  const files = ids("attachments");
  const times = ids("timeEntries");
  return Boolean(
    records.projects?.put?.some(
      (row) => row.parentId && projects.has(row.parentId) && !projects.has(row.id)
    ) ||
      records.sections?.put?.some((row) => projects.has(row.projectId) && !sections.has(row.id)) ||
      records.tasks?.put?.some((row) => projects.has(row.projectId) && !tasks.has(row.id)) ||
      records.attachments?.put?.some((row) => tasks.has(row.taskId) && !files.has(row.id)) ||
      records.timeEntries?.put?.some((row) => tasks.has(row.taskId) && !times.has(row.id))
  );
}

function deletions(move: ProjectMove): Change {
  const change: Change = {};
  for (const { kind, original } of move.rows) {
    change[kind] ??= {};
    const rows = change[kind];
    rows.delete ??= [];
    rows.delete.push(original);
  }
  return change;
}

function retirement(move: ProjectMove, snapshot: Snapshot, result: RunOutput) {
  const find = index(result.remote);
  const current = new Map(result.meta.map(({ id, seq }) => [id, seq]));
  const bases = new Map<string, number>();
  const changes: Outgoing[] = [];
  if (
    added(move, result.remote) ||
    added(move, {
      projects: { put: snapshot.projects },
      sections: { put: snapshot.sections },
      tasks: { put: snapshot.tasks },
      attachments: { put: snapshot.attachments },
      timeEntries: { put: snapshot.timeEntries },
    })
  )
    return undefined;
  for (const { kind, original, base } of move.rows) {
    const id = syncKey(move.source, kind, original);
    if (!find(kind, original)) {
      if (!result.remote[kind]?.delete?.includes(original)) return undefined;
      continue;
    }
    if (!base || current.get(id) !== base) return undefined;
    bases.set(id, base);
    changes.push({
      entry: { id, account: move.source, kind, record: original, version: 0, at: 0 },
      data: null,
    });
  }
  return { changes, bases };
}

/** Verify both independent accounts before retiring any source row. Never accept a move claim from a server. */
export async function finishMove(
  move: ProjectMove,
  source: Side,
  target: Side,
  unchanged: () => boolean
) {
  const snapshot = source.input.snapshot;
  if (!belongs(move, snapshot, "copy") || !(await copied(move, target))) return "conflict";
  const result = await read(source);
  const prepared = retirement(move, snapshot, result);
  if (!prepared) return "conflict";
  const { changes, bases } = prepared;
  if (!unchanged()) return "retry";
  // A lost response can be reconciled only when the entire original already disappeared.
  if (!changes.length) return belongs(move, snapshot, "original") ? deletions(move) : "gone";
  if (changes.length !== move.rows.length || !belongs(move, snapshot, "original"))
    return "conflict";
  const retired = await source.adapter.retire?.({
    ...source.input,
    account: { ...source.input.account, state: result.state },
    changes,
    meta: bases,
  });
  if (!retired) return "conflict";
  return unchanged() ? deletions(move) : "retry";
}
