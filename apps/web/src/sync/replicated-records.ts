import { deviceSettingsFields } from "@taskies/wasm";
import {
  blobKey,
  type Change,
  type Kind,
  type OutboxEntry,
  type Rows,
  SETTINGS,
  type Settings,
  type Snapshot,
  type SyncMeta,
  syncKey,
} from "@web/store/types";
import { same } from "@web/sync/taskies";
import type { Outgoing, Row, RunOutput } from "@web/sync/types";

/** Leaves the fields that only mean something on this device out of an outgoing record. */
export function portable(kind: Kind, row: Row): Row {
  if (kind === "projects") {
    const { account: _, ...rest } = row;
    return rest as Row;
  }
  if (kind === "settings") {
    const rest: Row = { ...row };
    for (const field of deviceSettingsFields()) delete rest[field];
    return rest;
  }
  return row;
}

/**
 * A pulled record as the device stores it: projects join the account, settings keep this
 * device's own fields.
 */
export function adopt(kind: Kind, row: Row, account: string, local: Settings): Row {
  if (kind === "projects") return { ...row, account };
  if (kind !== "settings" || row.id !== SETTINGS) return row;
  const settings = { ...row };
  const device: Row = local;
  for (const field of deviceSettingsFields()) {
    if (device[field] === undefined) delete settings[field];
    else settings[field] = device[field];
  }
  return settings;
}

export function uploadKey(account: string, id: string): string {
  return `${account}|uploads|${id}`;
}

/**
 * The upload marks of attachments deleted here or on the server. The server deletes their files in
 * time, so an attachment that comes back (undo, a restored backup) must upload its file again.
 */
export function deletedFiles(account: string, changes: Outgoing[], remote: Change): string[] {
  const here = changes.filter(({ entry, data }) => entry.kind === "attachments" && !data);
  const ids = [...here.map(({ entry }) => entry.record), ...(remote.attachments?.delete ?? [])];
  return ids.flatMap((id) => [blobKey(account, id), uploadKey(account, id)]);
}

export function confirmedUploads(
  account: string,
  changes: Outgoing[],
  done: string[],
  output: RunOutput,
  previous: ReadonlyMap<string, number>
): SyncMeta[] {
  // Only a local write confirmed by this account can authorize a deferred file upload.
  const sent = new Set(done);
  const revisions = new Map(output.meta.map(({ id, seq }) => [id, seq]));
  const seen = new Map(output.remote.attachments?.put?.map((row) => [row.id, row]));
  const meta = [...output.meta];
  for (const { entry, data } of changes) {
    if (entry.kind !== "attachments" || !data || !sent.has(entry.id)) continue;
    const seq = revisions.get(entry.id);
    const remoteFile = seen.get(entry.record);
    if (seq && (!remoteFile || same(remoteFile, data))) {
      meta.push({ id: uploadKey(account, entry.record), seq });
    }
  }
  for (const attachment of output.unchangedAttachments ?? []) {
    const id = syncKey(account, "attachments", attachment);
    const upload = uploadKey(account, attachment);
    const seq = revisions.get(id);
    if (seq && !sent.has(id) && previous.has(upload) && previous.get(upload) === previous.get(id)) {
      meta.push({ id: upload, seq });
    }
  }
  return meta;
}

export const HOME_RECORDS = new Set<Kind>(["labels", "filters", "views", "settings"]);

export function homeReplayId(account: string): string {
  return `${account}|readHome`;
}

export function localSettings(snapshot: Snapshot): Settings {
  return (
    snapshot.settings.find((row) => row.id === SETTINGS) ?? {
      id: SETTINGS,
      order: 0,
      defaults: {},
    }
  );
}

export function homeSelection(
  before: Snapshot,
  after: Snapshot,
  entries: OutboxEntry[]
): SyncMeta | undefined {
  const home = localSettings(after).homeAccount;
  if (!home || home === localSettings(before).homeAccount) return;
  for (const entry of entries) {
    if (entry.account === home && HOME_RECORDS.has(entry.kind)) entry.initializeHome = true;
  }
  return { id: homeReplayId(home), seq: 1 };
}

export function receivedHomeEntries(
  deferred: Outgoing[],
  incoming: Change,
  changed: (id: string) => boolean
): string[] {
  return deferred.flatMap(({ entry }) => {
    const rows = incoming[entry.kind];
    const received = rows?.put?.some(({ id }) => id === entry.record) ?? false;
    return !changed(entry.id) && (received || rows?.delete?.includes(entry.record))
      ? [entry.id]
      : [];
  });
}

export function keepHomeRouting(rows: Rows<Row>, local: Settings, account: string): Rows<Row> {
  if (!rows.delete?.includes(SETTINGS) || local.homeAccount !== account) return rows;
  // A deleted server settings record resets shared preferences without unselecting Home.
  return {
    put: [...(rows.put ?? []), { id: SETTINGS, order: 0, defaults: {} }],
    delete: rows.delete.filter((id) => id !== SETTINGS),
  };
}
