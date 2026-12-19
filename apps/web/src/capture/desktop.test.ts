import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { answerCapture } from "@web/capture/desktop";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let workspace: Workspace;

beforeEach(async () => {
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => Date.UTC(2026, 11, 4, 12),
    () => `id-${++next}`
  );
});

describe("answerCapture", () => {
  test("adds the text and answers with its id", async () => {
    const answer = await answerCapture(workspace, { id: "a", text: "Pay rent p2", at: 0 });
    expect(answer).toEqual({ id: "a", saved: true });
    expect(workspace.getState().tasks[0]?.title).toBe("Pay rent");
  });

  test("answers not saved when no title is left", async () => {
    const answer = await answerCapture(workspace, { id: "b", text: " ", at: 0 });
    expect(answer).toEqual({ id: "b", saved: false });
  });
});
