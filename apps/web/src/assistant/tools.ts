// Runs the helper's tool calls with the MCP tools (`@taskies/wasm/tools`) against the workspace.
// A call first runs on a copy of the records; changes that delete, or that touch many records,
// wait for the person to confirm, and every applied change is one undo step.

import type { ToolRecord } from "@taskies/wasm/tools";
import type { ToolCall, ToolResult, ToolSpec } from "@web/assistant/types";
import { newId } from "@web/ids";
import { KINDS, type Snapshot } from "@web/store/types";
import { joinedProjects } from "@web/sync/shares";
import type { Workspace } from "@web/workspace/workspace";

/** What the tools answer: the JSON-RPC reply (`null` for a notification) and the writes. */
export type ToolAnswer = {
  reply: unknown;
  puts: { kind: string; id: string; data: unknown; updatedAt: number }[];
};

/** `answerMcp` of `@taskies/wasm/tools`, injected so tests can run without the app. */
export type Answer = (
  body: string,
  records: ToolRecord[],
  now: number,
  ids: string[]
) => ToolAnswer;

/** Every row of the workspace as the tools read them. */
export function toRecords(snapshot: Snapshot, joined?: ReadonlySet<string>): ToolRecord[] {
  return KINDS.flatMap((kind) =>
    (snapshot[kind] as { id: string }[]).map((row) => ({
      kind,
      id: row.id,
      data: row,
      ...(kind === "projects" && joined?.has(row.id) ? { joined: true } : {}),
    }))
  );
}

/** The undo label of changes made by the helper. */
export const HELPER_LABEL = "Changed by the AI helper";

/** More writes than this in one call count as a bulk change and need a confirmation. */
export const BULK = 5;

/** A change waiting for the person: what the tool says it did, and how many records. */
export type Proposal = { tool: string; summary: string; count: number; destructive: boolean };

/** Asks the person to confirm a change; resolves `true` to apply it. */
export type Confirm = (proposal: Proposal) => Promise<boolean>;

/** One line of the action log. */
export type Action = { at: number; tool: string; summary: string; applied: boolean };

type Rpc = { result?: { tools?: RpcTool[]; content?: { text?: string }[]; isError?: boolean } };
type RpcTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

const IDS = 64;

export class Toolbox {
  constructor(
    private readonly workspace: Workspace,
    private readonly answer: Answer,
    /** Projects the helper must not see (with their sections, tasks and time). */
    private readonly hidden: ReadonlySet<string> | (() => ReadonlySet<string>) = new Set(),
    private readonly now: () => number = Date.now
  ) {}

  /** The tools, as `tools/list` describes them. */
  specs(): ToolSpec[] {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const { reply } = this.answer(body, [], this.now(), []);
    return ((reply as Rpc).result?.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      readOnly: tool.annotations?.readOnlyHint ?? false,
      destructive: tool.annotations?.destructiveHint ?? false,
    }));
  }

  /** The records the helper may read: everything outside hidden projects. */
  records(joined?: ReadonlySet<string>): ToolRecord[] {
    const records = toRecords(this.workspace.snapshot(), joined);
    const hidden = typeof this.hidden === "function" ? this.hidden() : this.hidden;
    if (hidden.size === 0) return records;
    const tasks = new Set<string>();
    for (const record of records) {
      const data = record.data as { projectId?: string };
      if (record.kind === "tasks" && data.projectId && hidden.has(data.projectId)) {
        tasks.add(record.id);
      }
    }
    return records.filter((record) => {
      const data = record.data as { projectId?: string; taskId?: string };
      if (record.kind === "projects") return !hidden.has(record.id);
      if (record.kind === "sections" || record.kind === "tasks") {
        return !(data.projectId && hidden.has(data.projectId));
      }
      if (record.kind === "timeEntries" || record.kind === "attachments") {
        return !(data.taskId && tasks.has(data.taskId));
      }
      return true;
    });
  }

  /**
   * Runs one call: on a copy first, then, once confirmed where needed, for real. Returns what
   * the model hears and the action log line (`undefined` for reads).
   */
  async run(
    call: ToolCall,
    spec: ToolSpec | undefined,
    confirm: Confirm
  ): Promise<{ result: ToolResult; action?: Action }> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: call.name, arguments: call.input ?? {} },
    });
    const ids = Array.from({ length: IDS }, newId);
    const joined =
      call.name === "add_task"
        ? new Set(joinedProjects(await this.workspace.deviceAccounts()))
        : undefined;
    const { reply, puts } = this.answer(body, this.records(joined), this.now(), ids);
    const rpc = reply as Rpc & { error?: { message?: string } };
    const text =
      rpc.result?.content?.map((item) => item.text ?? "").join("\n") ??
      rpc.error?.message ??
      "The tool gave no answer.";
    const isError = rpc.result?.isError ?? Boolean(rpc.error);
    if (puts.length === 0) return { result: { id: call.id, text, isError } };

    const destructive = spec?.destructive ?? false;
    const summary = text.split("\n")[0] ?? call.name;
    if (destructive || puts.length > BULK) {
      const proposal = { tool: call.name, summary, count: puts.length, destructive };
      if (!(await confirm(proposal))) {
        return {
          result: { id: call.id, text: "The person declined this change.", isError: true },
          action: { at: this.now(), tool: call.name, summary, applied: false },
        };
      }
    }
    await this.workspace.applyTools(HELPER_LABEL, puts);
    return {
      result: { id: call.id, text, isError },
      action: { at: this.now(), tool: call.name, summary, applied: true },
    };
  }
}
