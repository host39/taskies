import type { SyncRecord } from "@taskies/contracts";
import type { Label, Task } from "@taskies/wasm";
import type { Sync } from "@web/sync/engine";
import type { MilestonesPair, MilestonesProjectPair } from "@web/sync/milestones-pairing";
import { Peer, PeerError } from "@web/sync/peer";
import { z } from "zod";

type Labels = {
  pair: MilestonesPair;
  peer: Peer;
  task: Task;
  row: SyncRecord;
  base: number;
  project: MilestonesProjectPair;
  labels: Label[];
  remote: Awaited<ReturnType<Peer["milestonesLabels"]>>;
};

function requireMilestonesLabelLinks(
  local: string | undefined,
  remote: string | undefined,
  labelId: string,
  remoteId: string,
  action: "pair" | "add"
) {
  if ((local && local !== remoteId) || (remote && remote !== labelId))
    throw new PeerError("One selected label is already paired with another label.");
  if (action === "add" && (!local || !remote))
    throw new PeerError("Finish linking these same two labels before adding the label.");
}

export function labelChoices({ pair, labels, remote, row }: Labels) {
  const assigned = z.object({ labels: z.array(z.string()) }).parse(row.data).labels;
  return {
    taskies: labels.map(({ id, name, links }) => ({
      id,
      name,
      linkedId: links?.find((link) => link.app === "milestones" && link.server === pair.server)?.id,
    })),
    milestones: remote.map(({ id, name, links }) => ({
      id,
      name,
      linkedId: links.find((link) => link.server === pair.taskies)?.id,
      assigned: assigned.includes(id),
    })),
  };
}

export async function editLabel(
  { pair, peer, task, row, base, project, labels, remote }: Labels,
  sync: Sync,
  id: string,
  signal: AbortSignal,
  labelId: string,
  remoteId: string,
  action: "pair" | "add"
) {
  const label = labels.find((label) => label.id === labelId);
  const selected = remote.find((label) => label.id === remoteId);
  const labelBase = sync.labelSequence(id, labelId);
  const token = sync.secret(id);
  if (!label || !selected || !labelBase || !token)
    throw new PeerError(
      "The selected label or its account is unavailable. Reload the label choices."
    );
  const localLink = label.links?.find(
    (link) => link.app === "milestones" && link.server === pair.server
  );
  const remoteLink = selected.links.find((link) => link.server === pair.taskies);
  requireMilestonesLabelLinks(localLink?.id, remoteLink?.id, labelId, remoteId, action);
  const own = new Peer(pair.taskies, signal);
  await own.ownPairedLabel(token, {
    id: labelId,
    base: labelBase,
    taskId: task.id,
    taskBase: base,
    server: pair.server,
    remoteTask: pair.remoteId,
    remoteLabel: remoteId,
    linked: true,
    ...(action === "add" && { verifyAssignment: true }),
  });
  try {
    await peer.writeMilestonesLabel(pair.token, {
      labelId: remoteId,
      base: selected.seq,
      taskId: pair.remoteId,
      taskBase: row.seq,
      taskiesServer: pair.taskies,
      taskiesTaskId: task.id,
      taskiesLabelId: labelId,
      linked: true,
      ...(action === "add" && { assignProjectId: project.remoteProjectId }),
    });
  } catch (error) {
    if (action === "add") throw error;
    throw new PeerError(
      "The label link may be incomplete. Reload the labels and pair the same two IDs again."
    );
  }
}
