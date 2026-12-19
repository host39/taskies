import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { addCaptured } from "@web/capture/capture";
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

describe("addCaptured", () => {
  test("adds each text as a task in the Inbox with quick add syntax", async () => {
    const at = new Date(2026, 11, 1, 9).getTime();
    const count = await addCaptured(workspace, [
      { text: "Call Sam tomorrow p1 @phone", at },
      { text: "  Buy milk ", at },
    ]);
    expect(count).toBe(2);
    const [call, milk] = workspace.getState().tasks;
    expect(call?.title).toBe("Call Sam");
    expect(call?.priority).toBe(1);
    // `tomorrow` counts from when the text was typed.
    expect(call?.due?.date).toBe("2026-12-02");
    expect(workspace.label(call?.labels[0] ?? "")?.name).toBe("phone");
    expect(milk?.title).toBe("Buy milk");
    expect(milk?.projectId).toBe(call?.projectId);
  });

  test("skips text with no title left", async () => {
    const count = await addCaptured(workspace, [{ text: "   ", at: 0 }]);
    expect(count).toBe(0);
    expect(workspace.getState().tasks).toHaveLength(0);
  });
});
