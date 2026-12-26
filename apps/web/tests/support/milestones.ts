import type { Access, Memory } from "@taskies/wasm/crypto";
import { type MilestonesPair, storeMilestonesLink } from "@web/sync/milestones-pairing";

/** The device secret of a Milestones link with one paired task, as the app stores it. */
export function savedPair(pair: MilestonesPair): string {
  return storeMilestonesLink({ binding: pair, pairs: [pair] });
}

/** What the fake Taskies adapter reports after syncing an open vault. */
export function milestonesVault(access: Access = "server"): NonNullable<Memory> {
  return { kid: "fixture-key", epoch: 1, verifier: "fixture-verifier", access };
}
