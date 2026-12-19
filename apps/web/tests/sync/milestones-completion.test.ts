import { expect, test } from "@rstest/core";
import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import {
  completionPush,
  decideCompletion,
  eligibleMilestonesCompletion,
} from "@web/sync/milestones-completion";
import type { MilestonesPair } from "@web/sync/milestones-pairing";

test("a one-sided status change syncs once in either direction", () => {
  expect(decideCompletion({ agreed: false }, 25, false, 3)).toEqual({
    kind: "remote",
    pending: { localAt: 25, base: 3 },
  });
  expect(decideCompletion({ agreed: true }, 25, false, 3)).toEqual({ kind: "local", done: false });
  expect(decideCompletion({ agreed: true }, null, true, 3)).toEqual({
    kind: "remote",
    pending: { localAt: null, base: 3 },
  });
  expect(decideCompletion(undefined, null, true, 3, "milestones")).toEqual({
    kind: "local",
    done: true,
  });
  expect(() => decideCompletion(undefined, null, true, 3)).toThrow("Choose which app");
});

test("a lost acknowledgement never echoes the completion and a newer opposite version pauses", () => {
  const state = { agreed: false, pending: { localAt: 25, base: 3 } };
  expect(decideCompletion(state, 25, true, 4)).toEqual({ kind: "settled", done: true });
  expect(decideCompletion(state, 25, false, 3)).toEqual({ kind: "remote", pending: state.pending });
  expect(() => decideCompletion(state, 25, false, 4)).toThrow("changed during sync");
  expect(() => decideCompletion(state, 26, false, 3)).toThrow("changed during sync");
});

test("the push uses the observed exact base and keeps all non-completion fields", () => {
  const pair = {
    remoteId: "remote",
    localId: "local",
    taskies: "https://taskies.example.com",
  } as MilestonesPair;
  const data = {
    id: "remote",
    title: "Native tasks",
    completedAt: 15,
    links: [],
    labels: ["owned-label"],
  };
  const row: SyncRecord = { kind: "tasks", id: pair.remoteId, seq: 20, updatedAt: 5, data };
  expect(completionPush(pair, row, { base: 20, localAt: null })).toEqual({
    id: pair.remoteId,
    kind: "tasks",
    base: 20,
    updatedAt: 5,
    data: { ...data, completedAt: null },
    completionFor: { server: pair.taskies, id: pair.localId },
  });
  expect(() => completionPush(pair, row, { base: 19, localAt: null })).toThrow("changed");
  expect(eligibleMilestonesCompletion({ recurrence: {}, links: [] } as unknown as Task)).toBe(
    false
  );
  expect(
    eligibleMilestonesCompletion({
      links: [{ app: "habits", server: "https://habits.example.com", id: "walk" }],
    } as Task)
  ).toBe(false);
});
