import { expect, test } from "@rstest/core";
import type { PushChange, SyncRecord } from "@taskies/contracts";
import {
  type MilestonesPair,
  readPairedTask,
  reciprocalChange,
} from "@web/sync/milestones-pairing";

const remoteId = "01934567-89ab-7cde-8fab-123456789abc";
const pending: MilestonesPair = {
  token: "peer",
  taskies: "https://taskies.example.com",
  server: "https://milestones.example.com",
  owner: "taskies-owner",
  userId: "milestones-owner",
  localId: "task-1",
  remoteId,
  sequence: 10,
  pending: "add",
};
const work = {
  id: remoteId,
  title: "Milestones title",
  notes: "Milestones notes",
  labels: ["private-label"],
  links: [{ app: "habits", server: "https://habits.example.com", id: "walk" }],
};

test("scoped exchange selects one task and a committed write needs no replay", async () => {
  const calls: [string, number, PushChange[], string | undefined][] = [];
  const row: SyncRecord = { id: remoteId, kind: "tasks", seq: 10, updatedAt: 2, data: work };
  const peer = {
    async exchange(token: string, cursor: number, push: PushChange[], taskId?: string) {
      calls.push([token, cursor, push, taskId]);
      if (push[0]) {
        row.data = push[0].data;
        row.seq++;
        // Simulate a connection failure after the peer commits.
        throw new Error("response lost");
      }
      return { cursor: row.seq, accepted: [], rejected: [], more: false, pull: [row] };
    },
  };
  const before = await readPairedTask(peer, pending);
  const change = reciprocalChange(pending, before).change;
  expect(change?.data).toEqual({
    ...work,
    links: [...work.links, { app: "taskies", server: pending.taskies, id: pending.localId }],
  });
  if (!change) throw new Error("Expected a reciprocal update");
  await expect(
    peer.exchange(pending.token, pending.sequence, [change], pending.remoteId)
  ).rejects.toThrow();
  const after = await readPairedTask(peer, pending);
  expect(reciprocalChange(pending, after)).toEqual({
    detail: { title: work.title, notes: work.notes },
  });
  expect(calls.map(([, , push, scope]) => [push.length, scope])).toEqual([
    [0, remoteId],
    [1, remoteId],
    [0, remoteId],
  ]);
});

test("a newer task without the reciprocal reference is an ambiguous add", () => {
  const row: SyncRecord = { id: remoteId, kind: "tasks", seq: 11, updatedAt: 3, data: work };
  expect(() => reciprocalChange(pending, row)).toThrow("changed during linking");
  expect(reciprocalChange({ ...pending, pending: undefined }, row)).toEqual({ detail: undefined });
});
