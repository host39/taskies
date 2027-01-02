// The AI helper's screens: availability, chat items, settings, and chat.

import { beforeAll, describe, expect, rstest, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { renderPage } from "@test/render";
import { AssistantContext } from "@web/assistant/hooks";
import type { RecordChange } from "@web/assistant/preview";
import { Providers } from "@web/assistant/providers";
import { Chat } from "@web/components/Assistant/Chat";
import { askText, taskMessage, toItems } from "@web/components/Assistant/items";
import { ProposalText } from "@web/components/Assistant/ProposalText";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

let workspace: Workspace;
let sync: Sync;

beforeAll(async () => {
  await loadTestDomain();
  const store = new MemoryStore();
  workspace = await Workspace.open(store);
  await workspace.applyRemote(
    {},
    {
      accounts: {
        put: [
          {
            id: "studio",
            kind: "taskies",
            name: "Studio",
            url: "https://tasks.example",
            username: "",
            state: {},
            order: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
      secrets: { put: [{ id: "studio", secret: "session" }] },
    }
  );
  sync = await Sync.open(workspace, store, {});
  await workspace.addProject("Private");
});

function render(path: string, providers: Providers | null, chat = false): Promise<string> {
  return renderPage(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={workspace}>
        <SyncContext.Provider value={sync}>
          <AssistantContext.Provider value={providers && { providers }}>
            {chat ? <Chat /> : <AppRouter notices={{ memory: false, persistence: "persisted" }} />}
          </AssistantContext.Provider>
        </SyncContext.Provider>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

describe("chat items", () => {
  test("shows messages and each tool call with the first line of its result", () => {
    const items = toItems([
      { role: "user", text: "Add milk" },
      { role: "assistant", text: "", calls: [{ id: "c1", name: "add_task", input: {} }] },
      { role: "tools", results: [{ id: "c1", text: "Added Buy milk\n{json}", isError: false }] },
      { role: "assistant", text: "Done.\n", calls: [] },
    ]);
    expect(items).toEqual([
      { kind: "user", text: "Add milk" },
      { kind: "tool", name: "add_task", result: "Added Buy milk", failed: false },
      { kind: "assistant", text: "Done." },
    ]);
  });

  test("asking about a task names it and its id", () => {
    expect(askText({ id: "t1", title: "Pay rent" })).toBe('About the task "Pay rent" (id t1): ');
  });

  test("sends a selected title as data only while its task stays visible", () => {
    const task = { id: "t1", title: "Pay rent" };
    const draft = `${askText(task)}When is this due?`;
    expect(taskMessage(draft, task, [task])).toEqual({
      message: "About the selected task: When is this due?",
      selected: task,
    });
    expect(() => taskMessage(draft, task, [])).toThrow("selected task changed");
  });

  const show = (...records: RecordChange[]) => {
    const destinations = [...new Set(records.map(({ place }) => place))];
    return renderToString(
      <ProposalText proposal={{ tool: "update_tasks", destinations, records }} />
    )
      .replaceAll(/<!-- -->|<[^>]*>/g, " ")
      .replaceAll(/\s+/g, " ");
  };
  const rent = { id: "t1", kind: "tasks", name: "Pay rent", place: "Studio · Home" } as const;

  test("the confirm dialog shows old and new values", () => {
    const text = show(
      {
        ...rent,
        action: "change",
        fields: [
          { name: "Due Date", before: "Mon 4 Jan 2027", after: "Mon 11 Jan 2027" },
          { name: "Description", before: "To DE02 1203\nEvery month" },
        ],
      },
      {
        ...rent,
        id: "t2",
        action: "add",
        place: "Local · Inbox",
        fields: [{ name: "Labels", after: "home" }],
      },
      { ...rent, id: "t3", action: "change", fields: [] }
    );
    expect(text).toContain("Studio · Home Local · Inbox 3 records change ( update_tasks ).");
    expect(text).toContain(
      "Change task Pay rent Studio · Home Due Date : Mon 4 Jan 2027 → changes"
    );
    expect(text).toContain("Description Before To DE02 1203 Every month After None");
    expect(text).toContain("Add task Pay rent Local · Inbox Labels : home");
    expect(text).toContain("Change task Pay rent Studio · Home No changes");
    expect(text).toContain("You can undo this.");
    expect(text).not.toContain("This deletes data.");
  });

  test("the confirm dialog names a deleted record and warns", () => {
    const text = show({ ...rent, action: "delete", fields: [] });
    expect(text).toContain("1 record changes");
    expect(text).toContain("Delete task Pay rent");
    expect(text).toContain("This deletes data.");
  });

  test("the confirm dialog names its list of changes, and a keyboard can scroll it", () => {
    const records: RecordChange[] = [{ ...rent, action: "delete", fields: [] }];
    const proposal = { tool: "delete_task", destinations: [rent.place], records };
    expect(renderToString(<ProposalText proposal={proposal} />)).toContain(
      '<ul aria-label="Changes" tabindex="0"'
    );
  });

  test("the confirm dialog shows a small change in a long text", () => {
    const [start, end] = ["a".repeat(5_000), "z".repeat(5_000)];
    const text = show({
      ...rent,
      action: "change",
      fields: [{ name: "Description", before: `${start}1203${end}`, after: `${start}9999${end}` }],
    });
    const around = (value: string) => `…${"a".repeat(80)}${value}${"z".repeat(80)}…`;
    expect(text).toContain(`Before ${around("1203")} After ${around("9999")}`);
  });
});

const configured = async () => {
  const providers = new Providers(async () =>
    Response.json({ kind: "compatible", name: "Studio AI", model: "studio" })
  );
  await providers.refresh([{ id: "studio", url: "https://tasks.example", token: "session" }]);
  return providers;
};

describe("screens", () => {
  test("AI settings keep privacy and history controls without provider setup", async () => {
    const html = await render("/settings/assistant", await configured());
    expect(html).toContain("AI Helper");
    expect(html).toContain("Additional Access for Studio");
    expect(html).toContain("Hide These Projects from the Helper");
    expect(html).toContain("Private");
    expect(html).toContain("Clear Action Log");
    for (const control of ["Add Provider", "Test Connection", "Make Default"]) {
      expect(html).not.toContain(control);
    }
  });

  test("only enables the helper when a signed-in server offers it", async () => {
    const providers = new Providers();
    expect(await render("/inbox", providers)).not.toContain('href="/assistant"');
    const settings = await render("/settings", providers);
    expect(settings).not.toContain('href="/settings/assistant"');
    expect(settings).not.toContain('href="/settings/device-config"');
    expect(await render("/assistant", providers)).not.toContain("AI Helper");
    expect(await render("/settings/assistant", providers)).not.toContain("Clear Action Log");

    const managed = await configured();
    expect(await render("/search", providers)).not.toContain("Ask AI");
    expect(await render("/search", managed)).toContain("Ask AI");
    expect(await render("/settings", managed)).toContain('href="/settings/assistant"');
  });

  test("keeps the helper route open while its server configuration is loading", async () => {
    let finish: (response: Response) => void = () => undefined;
    const providers = new Providers(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const refreshing = providers.refresh([
      { id: "studio", url: "https://tasks.example", token: "session" },
    ]);
    expect(await render("/assistant", providers)).toContain("Checking for the AI Helper");
    finish(Response.json({ kind: "compatible", name: "Studio AI", model: "studio" }));
    await refreshing;
    expect(await render("/assistant", providers, true)).toContain("Message Studio AI");
  });

  test("shows the helper when discovery succeeds after coming back online", async () => {
    const network = new EventTarget();
    rstest.stubGlobal("addEventListener", network.addEventListener.bind(network));
    rstest.stubGlobal("removeEventListener", network.removeEventListener.bind(network));
    let attempts = 0;
    const providers = new Providers(async () => {
      if (++attempts === 1) throw new TypeError("Offline");
      return Response.json({ kind: "compatible", name: "Studio AI", model: "studio" });
    });
    const idle = () =>
      new Promise<void>((resolve) => {
        const unsubscribe = providers.subscribe(() => {
          if (providers.isLoading()) return;
          unsubscribe();
          resolve();
        });
      });
    const first = idle();
    const unwatch = providers.watch(sync);
    try {
      expect(attempts).toBe(1);
      await first;
      expect(await render("/search", providers)).not.toContain("Ask AI");

      const retried = idle();
      network.dispatchEvent(new Event("online"));
      expect(attempts).toBe(2);
      await retried;
      expect(await render("/search", providers)).toContain("Ask AI");
    } finally {
      unwatch();
      rstest.unstubAllGlobals();
    }
  });

  test("the chat displays the server's provider without a provider switcher", async () => {
    const html = await render("/assistant", await configured(), true);
    expect(html).toContain("Message Studio AI");
    expect(html).not.toContain("Your messages and relevant task data");
    expect(html).not.toContain("<select");
  });
});
