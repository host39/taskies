// Read historical rows independently. Keep the originals in the store so an invalid
// row can be recovered without creating a local delete or losing its pending edit.
import { checkSyncRecord } from "@taskies/wasm";
import { KINDS, type Kind, SETTINGS, type Snapshot } from "@web/store/types";

type Row = { id: string; projectId?: string } & Record<string, unknown>;

export function readableRecord(kind: Kind, row: Row): boolean {
  if (typeof row?.id !== "string" || !row.id) return false;
  try {
    checkSyncRecord(kind, row, row.id);
    return true;
  } catch {
    // Do not log field values or the domain error, which can contain private text.
    return false;
  }
}

export function reviewStored(snapshot: Snapshot) {
  const hidden = new Map<Kind, Set<string>>();
  // An import compares the unreadable original so it cannot overwrite another tab's repair.
  const raw = new Map<Kind, Map<string, Row>>();
  const lists = new Set<string>();
  let skipped = 0;
  for (const kind of KINDS) {
    const rows = snapshot[kind] as Row[];
    const valid = rows.filter((row) => {
      if (readableRecord(kind, row)) return true;
      skipped++;
      if (typeof row?.id === "string") {
        const ids = hidden.get(kind) ?? new Set<string>();
        ids.add(row.id);
        const originals = raw.get(kind) ?? new Map<string, Row>();
        originals.set(row.id, row);
        raw.set(kind, originals);
        hidden.set(kind, ids);
      }
      if (typeof row?.projectId === "string") lists.add(row.projectId);
      return false;
    });
    if (valid.length !== rows.length) (snapshot[kind] as typeof rows) = valid;
  }
  const list = snapshot.projects.find(({ id }) => lists.has(id));
  const location = list ? ` in “${list.name}”` : "";
  const warning = skipped
    ? `${skipped} stored ${skipped === 1 ? "record" : "records"}${location} could not be opened. The original data is still on this device.`
    : null;
  return { hidden, raw, warning };
}

/** Without a parent, sync cannot tell which account owns the row. Hold pending
 * writes until that lookup works again, otherwise they go out as deletes. */
export function pendingGuard(snapshot: Snapshot, hidden: Map<Kind, Set<string>>) {
  if (!hidden.size) return () => false;
  const projects = new Map(snapshot.projects.map((row) => [row.id, row.parentId]));
  const tasks = new Map(snapshot.tasks.map((row) => [row.id, row.projectId]));
  const sections = new Map(snapshot.sections.map((row) => [row.id, row.projectId]));
  const children = {
    timeEntries: new Map(snapshot.timeEntries.map((row) => [row.id, row.taskId])),
    attachments: new Map(snapshot.attachments.map((row) => [row.id, row.taskId])),
  };
  function blocked(project?: string | null): boolean {
    const seen = new Set<string>();
    while (project && !seen.has(project)) {
      if (hidden.get("projects")?.has(project)) return true;
      seen.add(project);
      project = projects.get(project);
    }
    return false;
  }
  return (kind: Kind, id: string): boolean => {
    if (hidden.get(kind)?.has(id)) return true;
    if (kind === "projects") return blocked(id);
    if (kind === "tasks") return blocked(tasks.get(id));
    if (kind === "sections") return blocked(sections.get(id));
    if (kind === "attachments" || kind === "timeEntries") {
      const task = children[kind].get(id);
      return !!task && (!!hidden.get("tasks")?.has(task) || blocked(tasks.get(task)));
    }
    return !!hidden.get("settings")?.has(SETTINGS);
  };
}
