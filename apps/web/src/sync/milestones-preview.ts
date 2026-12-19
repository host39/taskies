import type { Peer } from "@web/sync/peer";

export type MilestonesPreview = { projects: number; tasks: number; labels: number };

/** Count current records without storing the planning snapshot or session. */
export async function readMilestonesPreview(
  peer: Pick<Peer, "exchange">,
  token: string,
  verify: () => Promise<void>,
  signal: AbortSignal
): Promise<MilestonesPreview> {
  let cursor = 0;
  const records = new Map<string, keyof MilestonesPreview>();
  for (let page = 0; page < 200; page++) {
    signal.throwIfAborted();
    const response = await peer.exchange(token, cursor, []);
    for (const { kind, id, data } of response.pull) {
      if (kind !== "projects" && kind !== "tasks" && kind !== "labels")
        throw new Error("Milestones returned an invalid record.");
      const key = JSON.stringify([kind, id]);
      if (data === null) records.delete(key);
      else records.set(key, kind);
    }
    if (!response.more) {
      await verify();
      signal.throwIfAborted();
      const counts: MilestonesPreview = { projects: 0, tasks: 0, labels: 0 };
      for (const kind of records.values()) counts[kind]++;
      return counts;
    }
    cursor = response.cursor;
  }
  throw new Error("Milestones returned too many pages to preview.");
}
