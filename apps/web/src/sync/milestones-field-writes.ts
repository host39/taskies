import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import type { Sync } from "@web/sync/engine";
import { inactive } from "@web/sync/link-account";
import { waitForAccount } from "@web/sync/link-lock";
import { type NotesDraft, notesPush } from "@web/sync/milestones-notes";
import type { MilestonesDetails, MilestonesPair } from "@web/sync/milestones-pairing";
import {
  type PlanningDraft,
  planningInput,
  planningPush,
  samePlanning,
} from "@web/sync/milestones-planning";
import { type TitleDraft, titlePush } from "@web/sync/milestones-title";
import { Peer, PeerError } from "@web/sync/peer";

/** Write a reviewed field to one peer, then check any change received by Taskies. */
export class MilestonesFieldWrites {
  constructor(
    private readonly sync: Sync,
    private readonly milestonesTask: (id: string, localId: string) => Task | undefined
  ) {}

  async applyTitle(
    id: string,
    pair: MilestonesPair,
    localTitle: string,
    row: SyncRecord,
    peer: Peer,
    draft: TitleDraft,
    signal: AbortSignal
  ) {
    if (this.milestonesTask(id, pair.localId)?.title !== localTitle)
      throw new PeerError("The Taskies title changed during sync. Try again.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [titlePush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "The Milestones title could not be saved. Check it and try again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const local = new Peer(pair.taskies, signal);
    const sequence = await local.mirrorTitle(token, {
      id: pair.localId,
      title: draft.title,
      base: draft.base,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    if ((this.sync.taskSequence(id, pair.localId) ?? 0) < sequence)
      throw new PeerError("The title was saved. Sync Taskies and retry to refresh it.");
  }

  async applyNotes(
    id: string,
    pair: MilestonesPair,
    before: string,
    row: SyncRecord,
    peer: Peer,
    draft: NotesDraft,
    signal: AbortSignal
  ) {
    if (
      this.milestonesTask(id, pair.localId)?.notes !== before ||
      this.sync.taskHasPendingChange(id, pair.localId)
    )
      throw new PeerError("Sync the selected Taskies notes before editing the paired task.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [notesPush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "Milestones declined the notes edit. Check the linked notes before trying again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const sequence = await new Peer(pair.taskies, signal).mirrorNotes(token, {
      id: pair.localId,
      base: draft.base,
      notes: draft.value,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    if (
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence ||
      this.milestonesTask(id, pair.localId)?.notes !== draft.value
    )
      throw new PeerError("The notes edit was saved. Sync Taskies and retry to refresh it.");
  }

  async applyPlanning(
    id: string,
    pair: MilestonesPair,
    row: SyncRecord,
    peer: Peer,
    detail: MilestonesDetails,
    original: PlanningDraft["value"],
    draft: PlanningDraft,
    signal: AbortSignal
  ) {
    const task = this.milestonesTask(id, pair.localId);
    const input = task && planningInput(original.field, task, detail.planning);
    if (!input?.values || !samePlanning(input.values.taskies, original))
      throw new PeerError("The Taskies planning fields changed during sync. Try again.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [planningPush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "Milestones declined the planning edit. Refresh before trying again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const sequence = await new Peer(pair.taskies, signal).mirrorPlanning(token, {
      id: pair.localId,
      base: draft.base,
      server: pair.server,
      remoteId: pair.remoteId,
      planning: draft.value,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    const updated = this.milestonesTask(id, pair.localId);
    const saved = updated && planningInput(original.field, updated, detail.planning);
    if (
      !saved?.values ||
      !samePlanning(saved.values.taskies, draft.value) ||
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence
    )
      throw new PeerError("The planning edit was saved. Sync Taskies and retry to refresh it.");
  }
}
