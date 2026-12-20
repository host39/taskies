type Revisions = { taskies: number; milestones: number };
type State = { seq: number; deleted: boolean };
type PairState = { taskies: State | undefined; milestones: State | undefined };

export function deletionDirection(reviewed: Revisions, pair: PairState) {
  const { taskies, milestones } = pair;
  // A missing projection or detached link is never a tombstone.
  if (!taskies || !milestones)
    throw new Error("Deletion sync needs proof from both linked leaf tasks.");
  if (!taskies.deleted && !milestones.deleted) return "live";
  if (
    (taskies.deleted && taskies.seq <= reviewed.taskies) ||
    (milestones.deleted && milestones.seq <= reviewed.milestones)
  )
    throw new Error("The returned deletion predates the reviewed sync revisions.");
  if (taskies.deleted && milestones.deleted) return "settled";
  if (taskies.deleted && milestones.seq === reviewed.milestones) return "milestones";
  if (milestones.deleted && taskies.seq === reviewed.taskies) return "taskies";
  throw new Error(
    "The remaining task changed after review. Open it to decide whether to keep or delete it."
  );
}
