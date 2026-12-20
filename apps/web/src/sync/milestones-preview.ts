import type { Peer } from "@web/sync/peer";

type Counts = { projects: number; tasks: number; labels: number };
type RecordSummary = {
  kind: keyof Counts;
  id: string;
  title?: string;
  project?: string;
  archived?: boolean;
};
export type MilestonesPreview = Counts & {
  selectable: { id: string; title: string }[];
  projectChoices: { id: string; title: string }[];
  owner?: string;
  server?: string;
};

/** Count current records without storing the planning snapshot or session. */
export async function readMilestonesPreview(
  peer: Pick<Peer, "exchange">,
  token: string,
  verify: () => Promise<void>,
  signal: AbortSignal
): Promise<MilestonesPreview> {
  let cursor = 0;
  const records = new Map<string, RecordSummary>();
  for (let page = 0; page < 200; page++) {
    signal.throwIfAborted();
    const response = await peer.exchange(token, cursor, []);
    for (const { kind, id, data } of response.pull) {
      if (kind !== "projects" && kind !== "tasks" && kind !== "labels")
        throw new Error("Milestones returned an invalid record.");
      const key = JSON.stringify([kind, id]);
      if (data === null) records.delete(key);
      else records.set(key, fields(kind, id, data));
    }
    if (!response.more) {
      await verify();
      signal.throwIfAborted();
      return summarize(records.values());
    }
    cursor = response.cursor;
  }
  throw new Error("Milestones returned too many pages to preview.");
}

function fields(kind: keyof Counts, id: string, data: unknown): RecordSummary {
  if (!data || typeof data !== "object") return { kind, id };
  const name = kind === "projects" ? "name" : "title";
  const fields = data as Record<string, unknown>;
  return {
    kind,
    id,
    title: typeof fields[name] === "string" ? fields[name] : undefined,
    project: typeof fields.projectId === "string" ? fields.projectId : undefined,
    archived: fields.archived === true,
  };
}

function summarize(records: Iterable<RecordSummary>): MilestonesPreview {
  const list = [...records];
  const projects = new Map(
    list.filter(({ kind }) => kind === "projects").map(({ id, title }) => [id, title])
  );
  const result: MilestonesPreview = {
    projects: 0,
    tasks: 0,
    labels: 0,
    selectable: [],
    projectChoices: [],
  };
  for (const { kind, id, title, project, archived } of list) {
    result[kind]++;
    if (kind === "projects" && title && !archived) result.projectChoices.push({ id, title });
    if (kind === "tasks" && title) {
      const parent = project && projects.get(project);
      result.selectable.push({ id, title: parent ? `${parent} / ${title}` : title });
    }
  }
  return result;
}
