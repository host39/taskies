import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { type Answer, clientConfig, MCP_LABEL, mcpEnabled, respond, toRecords } from "@web/mcp";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { INBOX, Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let workspace: Workspace;

beforeEach(async () => {
  let next = 0;
  workspace = await Workspace.open(
    new MemoryStore(),
    () => 100,
    () => `id-${++next}`
  );
});

describe("desktop MCP", () => {
  test("the tools read every row of the workspace", async () => {
    await workspace.addTask({ title: "Read" });
    const records = toRecords(workspace.snapshot());
    expect(records).toContainEqual(expect.objectContaining({ kind: "projects", id: INBOX }));
    expect(records.filter((record) => record.kind === "tasks")).toHaveLength(1);
  });

  test("writes are stored as one undoable step and the reply comes back", async () => {
    const task = await workspace.addTask({ title: "Old" });
    let seen = "";
    const answer: Answer = (body, _records, _now, ids) => {
      seen = body;
      expect(ids.length).toBeGreaterThan(0);
      return {
        reply: { jsonrpc: "2.0", id: 1, result: {} },
        puts: [
          { kind: "tasks", id: task.id, data: { ...task, title: "New" }, updatedAt: 1 },
          { kind: "keyring", id: "keyring", data: {}, updatedAt: 1 },
        ],
      };
    };
    const reply = await respond(workspace, { jsonrpc: "2.0", id: 1, method: "tools/call" }, answer);
    expect(JSON.parse(seen).method).toBe("tools/call");
    expect(reply).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(workspace.task(task.id)?.title).toBe("New");
    expect(workspace.getState().undo?.label).toBe(MCP_LABEL);
    await workspace.undo();
    expect(workspace.task(task.id)?.title).toBe("Old");
  });

  test("a null document deletes the record", async () => {
    const task = await workspace.addTask({ title: "Gone" });
    await respond(workspace, "{}", () => ({
      reply: null,
      puts: [{ kind: "tasks", id: task.id, data: null, updatedAt: 1 }],
    }));
    expect(workspace.task(task.id)).toBeUndefined();
  });

  test("the setting is per device, and the client config starts the bridge", () => {
    expect(mcpEnabled({ getItem: () => "on" })).toBe(true);
    expect(mcpEnabled({ getItem: () => null })).toBe(false);
    const config = JSON.parse(clientConfig({ port: 1, token: "t", command: "/opt/taskies" }));
    expect(config.mcpServers.taskies).toEqual({ command: "/opt/taskies", args: ["--mcp"] });
  });
});
