import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { addCaptured } from "@web/capture/capture";
import { MemoryStore } from "@web/store/memory";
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

  test("keeps the original text if parsing leaves no title", async () => {
    const at = new Date(2026, 11, 1, 9).getTime();
    expect(
      await addCaptured(workspace, [
        { text: " tomorrow ", at },
        { text: "p1", at },
        { text: "@home", at },
        { text: "   ", at },
      ])
    ).toBe(3);
    const [date, priority, label] = workspace.getState().tasks;
    expect(date).toMatchObject({ title: "tomorrow", due: { date: "2026-12-02" } });
    expect(priority).toMatchObject({ title: "p1", priority: 1 });
    expect(label?.title).toBe("@home");
    expect(workspace.label(label?.labels[0] ?? "")?.name).toBe("home");
  });

  test("applies reminder defaults to a task captured from the tray", async () => {
    await workspace.setDefaults({ reminders: [{ kind: "beforeDue", minutes: 15 }] });

    await addCaptured(workspace, [{ text: "Take out the bins tomorrow", at: 0 }]);

    expect(workspace.getState().tasks[0]).toMatchObject({
      title: "Take out the bins",
      reminders: [{ kind: "beforeDue", minutes: 15 }],
    });
  });

  test("uses shared membership to keep a typed name or section in the right list", async () => {
    await workspace.applyRemote(
      {
        projects: {
          put: [
            {
              id: "shared",
              name: "Work",
              account: "account",
              parentId: null,
              color: "",
              inbox: false,
              order: 0,
              createdAt: 1,
              updatedAt: 1,
            },
            {
              id: "own",
              name: "Work",
              parentId: null,
              color: "",
              inbox: false,
              order: 10,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        sections: {
          put: [
            {
              id: "login",
              name: "login",
              projectId: "shared",
              order: 0,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
      },
      {
        accounts: {
          put: [
            {
              id: "account",
              name: "Work Account",
              kind: "taskies",
              url: "https://taskies.example",
              username: "",
              state: {
                cursor: 1,
                shares: { shared: { role: "editor", owner: "owner", ownerName: "Alex" } },
              },
              order: 0,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
      }
    );
    await addCaptured(workspace, [
      { text: "Ask for a raise #Work", at: 0 },
      { text: "Fix the /login page before the audit", at: 0 },
    ]);
    const [named, literal] = workspace.getState().tasks;
    expect(named).toMatchObject({ title: "Ask for a raise", projectId: "own" });
    expect(literal).toMatchObject({
      title: "Fix the /login page before the audit",
      projectId: workspace.inbox().id,
    });
  });

  test("skips text with no title left", async () => {
    const count = await addCaptured(workspace, [{ text: "   ", at: 0 }]);
    expect(count).toBe(0);
    expect(workspace.getState().tasks).toHaveLength(0);
  });
});
