import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { answerCapture } from "@web/capture/desktop";
import { MemoryStore } from "@web/store/memory";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let workspace: Workspace;
let store: MemoryStore;

beforeEach(async () => {
  let next = 0;
  store = new MemoryStore();
  workspace = await Workspace.open(
    store,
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

  test("retrying a slow acknowledgement after a restart saves one task", async () => {
    const request = { id: "request-1", text: "tomorrow", at: 0 };
    const results = await Promise.all([
      answerCapture(workspace, request),
      answerCapture(workspace, request),
    ]);
    expect(results).toEqual([
      { id: request.id, saved: true },
      { id: request.id, saved: true },
    ]);
    const reopened = await Workspace.open(store);
    expect(await answerCapture(reopened, request)).toEqual({ id: request.id, saved: true });
    expect(reopened.getState().tasks.map(({ id, title }) => [id, title])).toEqual([
      [request.id, "tomorrow"],
    ]);
  });

  test("answers not saved when no title is left", async () => {
    const answer = await answerCapture(workspace, { id: "b", text: " ", at: 0 });
    expect(answer).toEqual({ id: "b", saved: false });
  });
});
