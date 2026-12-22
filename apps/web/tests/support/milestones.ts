import { type MilestonesPair, storeMilestonesLink } from "@web/sync/milestones-pairing";

/** The device secret of a Milestones link with one paired task, as the app stores it. */
export function savedPair(pair: MilestonesPair): string {
  return storeMilestonesLink({ binding: pair, pairs: [pair] });
}
