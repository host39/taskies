import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { answerMcp, loadTools, type ToolRecord } from "#ts/tools";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadTools({ module_or_path: await readFile(new URL("taskies_tools_wasm_bg.wasm", pkg)) });
});

const records: ToolRecord[] = [
  {
    kind: "projects",
    id: "inbox",
    data: { id: "inbox", name: "Inbox", inbox: true, createdAt: 1, updatedAt: 1 },
  },
];

const call = (id: number, name: string, args: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("answerMcp", () => {
  test("initialize answers with the server info and writes nothing", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    });
    const { reply, puts } = answerMcp(body, records, 1000, []);
    expect((reply as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe(
      "taskies"
    );
    expect(puts).toEqual([]);
  });

  test("a notification has no reply", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(answerMcp(body, records, 1000, []).reply).toBeNull();
  });

  test("add_task returns the write, and a later call in a batch sees it", () => {
    const body = `[${call(1, "add_task", { text: "Buy milk" })},${call(2, "search_tasks", { text: "milk" })}]`;
    const { reply, puts } = answerMcp(body, records, 1000, ["a", "b", "c"]);
    expect(puts.map((put) => put.kind)).toContain("tasks");
    const answers = reply as { id: number; result: { content: { text: string }[] } }[];
    expect(answers).toHaveLength(2);
    expect(JSON.stringify(answers[1]?.result)).toContain("Buy milk");
  });

  test("an unparsable body answers with a parse error", () => {
    const { reply } = answerMcp("{", records, 1000, []);
    expect((reply as { error: { code: number } }).error.code).toBe(-32700);
  });
});
