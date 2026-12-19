import { expect, test } from "@rstest/core";
import type { SyncResponse } from "@taskies/contracts";
import { readMilestonesPreview } from "@web/sync/milestones-preview";
import type { Peer } from "@web/sync/peer";

function source(...responses: SyncResponse[]) {
  const calls: [string, number, unknown[]][] = [];
  const peer: Pick<Peer, "exchange"> = {
    async exchange(token, cursor, push) {
      calls.push([token, cursor, push]);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected page");
      return response;
    },
  };
  return { peer, calls };
}

test("counts seen records once and removes tombstones as preview pages advance", async () => {
  const task = { kind: "tasks", id: "t1", seq: 1, updatedAt: 10, data: { id: "t1" } };
  const { peer, calls } = source(
    { cursor: 1, more: true, pull: [task], accepted: [], rejected: [] },
    {
      cursor: 3,
      more: false,
      pull: [
        { ...task, seq: 2, data: null },
        { kind: "projects", id: "p1", seq: 3, updatedAt: 20, data: { id: "p1" } },
      ],
      accepted: [],
      rejected: [],
    }
  );
  const controller = new AbortController();
  let checked = false;
  const result = await readMilestonesPreview(
    peer,
    "session",
    async () => {
      checked = true;
    },
    controller.signal
  );
  expect(checked).toBe(true);
  expect(result).toEqual({ projects: 1, tasks: 0, labels: 0, selectable: [] });
  expect(calls).toEqual([
    ["session", 0, []],
    ["session", 1, []],
  ]);
});

test("discards the preview on cancellation before account revalidation completes", async () => {
  const { peer } = source({ cursor: 0, more: false, pull: [], accepted: [], rejected: [] });
  const controller = new AbortController();
  await expect(
    readMilestonesPreview(peer, "session", async () => controller.abort(), controller.signal)
  ).rejects.toThrow();
});
