import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { answerMcp } from "@taskies/wasm/tools";
import { Assistant, hiddenProjects, MAX_ROUNDS } from "@web/assistant/assistant";
import { HELPER_LABEL, type Proposal, Toolbox } from "@web/assistant/tools";
import type { Provider, Reply, Request } from "@web/assistant/types";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain, loadTestTools } from "@web/testing/domain";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestTools();
});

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

/** A provider that plays back replies and records what it was sent. */
class Script implements Provider {
  sent: Request[] = [];
  constructor(private readonly replies: Reply[]) {}
  async reply(request: Request): Promise<Reply> {
    this.sent.push(structuredClone({ ...request, onText: undefined, signal: undefined }));
    const next = this.replies.shift() ?? { text: "Done.", calls: [], stop: "done" };
    request.onText?.(next.text);
    return next;
  }
}

let workspace: Workspace;
let storage: Storage;

beforeEach(async () => {
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => 1_000,
    () => `id-${++next}`
  );
  storage = memory();
});

const yes = async () => true;

describe("AI helper", () => {
  test("runs a tool, sends the result back, and keeps the answer", async () => {
    const script = new Script([
      {
        text: "",
        calls: [{ id: "c1", name: "add_task", input: { text: "Water plants" } }],
        stop: "tools",
      },
      { text: "Added it.", calls: [], stop: "done" },
    ]);
    const assistant = new Assistant(new Toolbox(workspace, answerMcp), storage);
    let streamed = "";
    await assistant.send(script, "Add water plants", {
      confirm: yes,
      onText: (delta) => {
        streamed += delta;
      },
    });
    expect(workspace.getState().tasks.map((task) => task.title)).toEqual(["Water plants"]);
    expect(workspace.getState().undo?.label).toBe(HELPER_LABEL);
    expect(script.sent[0]?.tools.some((tool) => tool.name === "delete_task")).toBe(true);
    const results = script.sent[1]?.turns.at(-1);
    expect(results?.role).toBe("tools");
    expect(JSON.stringify(results)).toContain("Water plants");
    expect(streamed).toBe("Added it.");
    expect(assistant.current().actions).toHaveLength(1);
    // The conversation survives a restart.
    expect(new Assistant(new Toolbox(workspace, answerMcp), storage).current().turns).toHaveLength(
      4
    );
  });

  test("a delete waits for the person; declining changes nothing", async () => {
    const task = await workspace.addTask({ title: "Keep me" });
    const proposals: Proposal[] = [];
    const script = new Script([
      {
        text: "",
        calls: [{ id: "c1", name: "delete_task", input: { id: task.id } }],
        stop: "tools",
      },
    ]);
    const assistant = new Assistant(new Toolbox(workspace, answerMcp), storage);
    await assistant.send(script, "Delete it", {
      confirm: async (proposal) => {
        proposals.push(proposal);
        return false;
      },
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.destructive).toBe(true);
    expect(workspace.task(task.id)).toBeDefined();
    expect(JSON.stringify(script.sent[1]?.turns.at(-1))).toContain("declined");
    expect(assistant.current().actions[0]?.applied).toBe(false);
  });

  test("hidden projects stay out of what the tools read", async () => {
    const project = await workspace.addProject({ name: "Private" });
    await workspace.addTask({ title: "Secret", projectId: project.id });
    await workspace.addTask({ title: "Open" });
    storage.setItem("taskies.assistant.hidden", JSON.stringify([project.id]));
    const toolbox = new Toolbox(workspace, answerMcp, hiddenProjects(storage));
    const titles = toolbox
      .records()
      .filter((record) => record.kind === "tasks")
      .map((record) => (record.data as { title: string }).title);
    expect(titles).toEqual(["Open"]);
  });

  test("stops after too many rounds", async () => {
    const loop: Reply = {
      text: "",
      calls: [{ id: "c", name: "get_today", input: {} }],
      stop: "tools",
    };
    const script = new Script(Array.from({ length: MAX_ROUNDS + 2 }, () => loop));
    const assistant = new Assistant(new Toolbox(workspace, answerMcp), storage);
    await assistant.send(script, "Loop", { confirm: yes });
    expect(script.sent).toHaveLength(MAX_ROUNDS);
    const last = assistant.current().turns.at(-1);
    expect(last?.role === "assistant" && last.text).toContain("too many steps");
  });

  test("clears the action log and keeps the conversation", () => {
    storage.setItem(
      "taskies.assistant.chat",
      JSON.stringify({
        turns: [{ role: "user", text: "Hi" }],
        actions: [{ at: 1, tool: "add_task", summary: "Added", applied: true }],
      })
    );
    const assistant = new Assistant(new Toolbox(workspace, answerMcp), storage);
    assistant.clearActions();
    expect(assistant.current()).toEqual({ turns: [{ role: "user", text: "Hi" }], actions: [] });
    expect(new Assistant(new Toolbox(workspace, answerMcp), storage).current().actions).toEqual([]);
  });
});
