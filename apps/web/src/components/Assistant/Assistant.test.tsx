// The AI helper's screens: the provider form, the chat items, the settings section and the chat.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { AssistantContext } from "@web/assistant/hooks";
import { Providers } from "@web/assistant/providers";
import { ProposalText } from "@web/components/Assistant/Chat";
import { askText, toItems } from "@web/components/Assistant/items";
import { toDraft, toInput, withKind } from "@web/components/Assistant/ProviderForm";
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

describe("provider form", () => {
  test("starts with the defaults of a kind and follows a kind change", () => {
    const draft = toDraft();
    expect(draft.kind).toBe("anthropic");
    expect(draft.name).toBe("Claude");
    const local = withKind(draft, "compatible");
    expect(local.name).toBe("Ollama");
    expect(local.baseUrl).toBe("http://localhost:11434/v1");
    const named = withKind({ ...local, name: "Home server" }, "openai");
    expect(named.name).toBe("Home server");
    expect(named.model).toBe("gpt-5");
  });

  test("needs a key for a new hosted provider, but not for a self-hosted one", () => {
    expect(() => toInput(toDraft())).toThrow("Enter your Anthropic API key.");
    const local = toInput(withKind(toDraft(), "compatible"), () => "p1");
    expect(local.config).toEqual({
      id: "p1",
      kind: "compatible",
      name: "Ollama",
      model: "llama3.3",
      baseUrl: "http://localhost:11434/v1",
    });
    expect(local.key).toBeUndefined();
    const noUrl = { ...withKind(toDraft(), "compatible"), baseUrl: " " };
    expect(() => toInput(noUrl)).toThrow("Enter the server's base URL");
  });

  test("editing with an empty key keeps the stored one", () => {
    const config = { id: "p2", kind: "openai" as const, name: "Work", model: "gpt-5" };
    const draft = toDraft(config);
    expect(draft.key).toBe("");
    expect(toInput(draft)).toEqual({ config, key: undefined });
    expect(toInput({ ...draft, key: " sk-new " }).key).toBe("sk-new");
  });
});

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

describe("screens", () => {
  test("Settings lists providers, the privacy notice and the projects to hide", async () => {
    const providers = new Providers(new MemoryStore(), memory());
    await providers.put({
      id: "local",
      kind: "compatible",
      name: "Home Ollama",
      model: "llama3.3",
      baseUrl: "http://localhost:11434/v1",
    });
    const html = render("/settings/assistant", providers);
    expect(html).toContain("AI Helper");
    expect(html).toContain("Home Ollama");
    expect(html).toContain("Self-hosted (OpenAI-compatible), llama3.3");
    expect(html).toContain("Default");
    expect(html).toContain("Test Connection");
    expect(html).toContain("Keys stay on this device.");
    expect(html).toContain("Hide These Projects from the Helper");
    expect(html).toContain("Private");
    expect(html).toContain("Clear Action Log");
  });

  test("the chat asks for a provider first", () => {
    const html = render("/assistant", null);
    expect(html).toContain("Taskies | AI Helper");
    expect(html).toContain("Set up an AI provider first");
    expect(html).toContain('href="/settings/assistant"');
  });

  test("the helper and Ask AI show only once a provider is set up", async () => {
    const providers = new Providers(new MemoryStore(), memory());
    const none = render("/inbox", providers);
    expect(none).not.toContain('href="/assistant"');
    expect(none).not.toContain("AI helper</span>");
    await providers.put({
      id: "local",
      kind: "compatible",
      name: "Ollama",
      model: "llama3.3",
      baseUrl: "http://localhost:11434/v1",
    });
    expect(providers.ready()).toBe(true);
    expect(render("/inbox", providers)).toContain('href="/assistant"');
  });

  test("the chat warns that hosted providers get the data, not self-hosted ones", async () => {
    const providers = new Providers(new MemoryStore(), memory());
    await providers.put({
      id: "local",
      kind: "compatible",
      name: "Ollama",
      model: "llama3.3",
      baseUrl: "http://localhost:11434/v1",
    });
    let html = render("/assistant", providers);
    expect(html).toContain("Message Ollama");
    expect(html).not.toContain("are sent to");
    await providers.put({ id: "claude", kind: "anthropic", name: "Claude", model: "m" }, "key");
    providers.select("claude");
    html = render("/assistant", providers);
    expect(html).toContain("are sent to Claude");
  });
});
