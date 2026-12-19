// The AI helper's screens: availability, chat items, settings, and chat.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { AssistantContext } from "@web/assistant/hooks";
import { Providers } from "@web/assistant/providers";
import { ProposalText } from "@web/components/Assistant/Chat";
import { askText, toItems } from "@web/components/Assistant/items";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

/** Local storage in memory. */
function memory(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: () => null,
    get length() {
      return items.size;
    },
  };
}

let workspace: Workspace;

beforeAll(async () => {
  await loadTestDomain();
  workspace = await Workspace.open(new MemoryStore());
  await workspace.addProject("Private");
});

function render(path: string, providers: Providers | null): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={workspace}>
        <AssistantContext.Provider value={providers && { providers }}>
          <AppRouter notices={{ memory: false, persistence: "persisted" }} />
        </AssistantContext.Provider>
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

  test("the confirm dialog says what changes and warns about deletes", () => {
    const html = renderToString(
      <ProposalText
        proposal={{ tool: "delete_task", summary: "Deleted 3 tasks", count: 3, destructive: true }}
      />
    );
    expect(html).toContain("Deleted 3 tasks");
    expect(html).toContain("3 records change");
    expect(html).toContain("This deletes data.");
    expect(html).toContain("You can undo this.");
  });
});

const local = {
  id: "local",
  kind: "compatible",
  name: "Home Ollama",
  model: "llama3.3",
  baseUrl: "http://localhost:11434/v1",
};

async function configured(entries: unknown[], defaultProvider?: string) {
  const providers = new Providers(new MemoryStore(), memory());
  await providers.importFile(JSON.stringify({ version: 1, providers: entries, defaultProvider }));
  return providers;
}

describe("screens", () => {
  test("AI settings keep privacy and history controls without provider setup", async () => {
    const html = render("/settings/assistant", await configured([local]));
    expect(html).toContain("AI Helper");
    expect(html).toContain("Hide These Projects from the Helper");
    expect(html).toContain("Private");
    expect(html).toContain("Clear Action Log");
    for (const control of ["Add Provider", "Test Connection", "Make Default", local.baseUrl]) {
      expect(html).not.toContain(control);
    }
  });

  test("hides the helper, its Settings page, and the direct chat when no file is installed", async () => {
    const providers = new Providers(new MemoryStore(), memory());
    expect(render("/inbox", providers)).not.toContain('href="/assistant"');
    const settings = render("/settings", providers);
    expect(settings).not.toContain('href="/settings/assistant"');
    expect(settings).toContain('href="/settings/device-config"');
    expect(render("/assistant", providers)).not.toContain("AI Helper");
    expect(render("/settings/assistant", providers)).not.toContain("Clear Action Log");

    await providers.importFile(JSON.stringify({ version: 1, providers: [local] }));
    expect(render("/inbox", providers)).toContain('href="/assistant"');
    expect(render("/settings", providers)).toContain('href="/settings/assistant"');
  });

  test("the chat uses the default from the file without a provider switcher or visible key", async () => {
    const providers = await configured(
      [
        local,
        {
          id: "hosted",
          kind: "anthropic",
          name: "Hosted",
          model: "model",
          apiKey: "test-secret",
        },
      ],
      "hosted"
    );
    const html = render("/assistant", providers);
    expect(html).toContain("Message Hosted");
    expect(html).toContain("are sent to Hosted");
    expect(html).not.toContain("Home Ollama");
    expect(html).not.toContain("test-secret");
    expect(html).not.toContain("<select");
  });
});
