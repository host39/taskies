// Runs the helper's tool calls with the MCP tools (`@taskies/wasm/tools`) against the workspace.
// Every change runs on a scoped copy first and needs confirmation before application.

import type { Account, Project } from "@taskies/wasm";
import type { answerMcp, McpAnswer, ToolRecord } from "@taskies/wasm/tools";
import { type Scope, visible } from "@web/assistant/access";
import { placeOf, preview, type RecordChange } from "@web/assistant/preview";
import type { ToolCall, ToolResult, ToolSpec } from "@web/assistant/types";
import { newId } from "@web/ids";
import { type Change, INBOX, KINDS, type Kind, type Snapshot } from "@web/store/types";
import { joinedProjects } from "@web/sync/shares";
import { apply, MoveRefused, type Workspace } from "@web/workspace/workspace";

export type ToolAnswer = McpAnswer;
export type Answer = typeof answerMcp;

/** Every row of the workspace as the tools read them. */
function toRecords(snapshot: Snapshot, joined?: ReadonlySet<string>): ToolRecord[] {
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

/** A change waiting for the person: the accounts and lists it touches, and each record. */
export type Proposal = { tool: string; destinations: string[]; records: RecordChange[] };

/** Asks the person to confirm a change; resolves `true` to apply it. */
export type Confirm = (proposal: Proposal) => Promise<boolean>;

/** One line of the action log. */
export type Action = { at: number; tool: string; summary: string; applied: boolean };

type Rpc = { result?: { tools?: RpcTool[]; content?: { text?: string }[]; isError?: boolean } };
type RpcTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

const IDS = 64;

export class Toolbox {
  constructor(
    private readonly workspace: Workspace,
    private readonly answer: Answer,
    private readonly access: () => Scope,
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
    }));
  }

  records(): ToolRecord[] {
    const scope = this.access();
    return toRecords(
      visible(this.workspace.snapshot(), scope),
      new Set(joinedProjects(scope.accounts))
    );
  }

  /**
   * Runs on a scoped copy, then applies the exact change after confirmation. Returns what
   * the model hears and the action log line (`undefined` for reads).
   */
  async run(call: ToolCall, confirm: Confirm): Promise<{ result: ToolResult; action?: Action }> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: call.name, arguments: call.input ?? {} },
    });
    const ids = Array.from({ length: IDS }, newId);
    const scope = this.access();
    const before = this.workspace.snapshot();
    const records = this.records();
    const localInbox = records.some((record) => record.kind === "projects" && record.id === INBOX);
    const { reply, puts } = this.answer(body, structuredClone(records), this.now(), ids, {
      localInbox,
    });
    const rpc = reply as Rpc & { error?: { message?: string } };
    const text =
      rpc.result?.content?.map((item) => item.text ?? "").join("\n") ??
      rpc.error?.message ??
      "The tool gave no answer.";
    const isError = rpc.result?.isError ?? Boolean(rpc.error);
    if (puts.length === 0) return { result: { id: call.id, text, isError } };

    const refused = {
      result: {
        id: call.id,
        text: "That change is outside the permitted lists or the data changed. Ask the person to review it.",
        isError: true,
      },
    };
    const staged = stage(before, scope, puts);
    if (!staged || isError) return refused;
    try {
      return await this.confirmEdit(call, confirm, before, scope, puts, staged, text, refused);
    } catch (error) {
      if (!(error instanceof MoveRefused)) throw error;
      return { result: { id: call.id, text: error.message, isError: true } };
    }
  }

  private async confirmEdit(
    call: ToolCall,
    confirm: Confirm,
    before: Snapshot,
    scope: Scope,
    puts: ToolAnswer["puts"],
    staged: Change,
    text: string,
    refused: { result: ToolResult }
  ): Promise<{ result: ToolResult; action?: Action }> {
    const plan = this.workspace.planTools(staged);
    const destinations = review(before, scope, puts, plan.change);
    if (destinations === null) return refused;
    const summary = text.split("\n")[0] ?? call.name;
    const changes = preview(before, apply(before, plan.change), plan.change, scope);
    if (!(await confirm({ tool: call.name, destinations, records: changes }))) {
      return {
        result: { id: call.id, text: "The person declined this change.", isError: true },
        action: { at: this.now(), tool: call.name, summary, applied: false },
      };
    }
    const latest = this.workspace.snapshot();
    if (KINDS.some((kind) => before[kind] !== latest[kind])) return refused;
    const stillAllowed = () =>
      JSON.stringify(review(latest, this.access(), puts, plan.change)) ===
      JSON.stringify(destinations);
    if (!stillAllowed()) return refused;
    await this.workspace.applyTools(HELPER_LABEL, plan, stillAllowed);
    return {
      result: { id: call.id, text, isError: false, applied: true },
      action: { at: this.now(), tool: call.name, summary, applied: true },
    };
  }
}

/** Prepare the exact change the workspace will commit if approved. */
function stage(before: Snapshot, scope: Scope, puts: ToolAnswer["puts"]): Change | null {
  const change: Record<string, { put: unknown[]; delete: string[] }> = {};
  for (const put of puts) {
    if (!KINDS.includes(put.kind as Kind)) return null;
    if (put.data && (put.data as { id: string }).id !== put.id) return null;
    if (put.kind === "projects" && put.data && !before.projects.some((row) => row.id === put.id))
      put.data = placed(put.data as Project, scope.source);
    const rows = change[put.kind] ?? { put: [], delete: [] };
    change[put.kind] = rows;
    if (put.data == null) rows.delete.push(put.id);
    else rows.put.push(put.data);
  }
  return change as Change;
}

/** A new project goes to the helper's account, and a sub-project stays with its parent. */
function placed(project: Project, source: Account): Project {
  return project.account || project.parentId ? project : { ...project, account: source.id };
}

/** Check both sides, including dependent rows and newly created destinations. */
function review(
  before: Snapshot,
  scope: Scope,
  puts: ToolAnswer["puts"],
  change: Change
): string[] | null {
  const after = apply(before, change);
  const old = visible(before, scope);
  const next = visible(after, scope);
  if (!completeDeletionScope(before, old, change)) return null;
  const destinations = new Set<string>();
  for (const put of puts) {
    const kind = put.kind as Kind;
    const exists = before[kind].some((row) => row.id === put.id);
    if (
      (exists || !put.data) &&
      !old[kind].some((row) => row.id === put.id) &&
      !isDeletedFilterView(put, old.filters, change.filters?.delete)
    )
      return null;
    if (put.data && !next[kind].some((row) => row.id === put.id)) return null;
    for (const snapshot of [old, next]) {
      const row = snapshot[kind].find((item) => item.id === put.id);
      if (row) destinations.add(placeOf({ snapshot, scope }, kind, row));
    }
  }
  return [...destinations];
}

function isDeletedFilterView(
  view: ToolAnswer["puts"][number],
  visibleFilters: Snapshot["filters"],
  deletedFilters: string[] | undefined
): boolean {
  return (
    view.kind === "views" &&
    view.data === null &&
    deletedFilters?.some(
      (id) => view.id === `filter:${id}` && visibleFilters.some((filter) => filter.id === id)
    ) === true
  );
}

// Deleting these also rewrites their dependents. Never orphan invisible rows.
function completeDeletionScope(before: Snapshot, old: Snapshot, change: Change): boolean {
  if (change.labels?.delete?.length && old.tasks.length !== before.tasks.length) return false;
  return !change.projects?.delete?.length || old.projects.length === before.projects.length;
}
