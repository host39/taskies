// Runs the helper's tool calls with the MCP tools (`@taskies/wasm/tools`) against the workspace.
// Every change runs on a scoped copy first and needs confirmation before application.

import type { ToolRecord } from "@taskies/wasm/tools";
import { type Scope, visible } from "@web/assistant/access";
import type { ToolCall, ToolResult, ToolSpec } from "@web/assistant/types";
import { newId } from "@web/ids";
import { type Change, KINDS, type Kind, type Snapshot } from "@web/store/types";
import { joinedProjects, projectShare } from "@web/sync/shares";
import { apply, type Workspace } from "@web/workspace/workspace";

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

/** A change waiting for the person: what the tool says it did, and how many records. */
export type Proposal = {
  tool: string;
  summary: string;
  count: number;
  destructive: boolean;
  destinations?: string[];
  notes?: string[];
};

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
      readOnly: tool.annotations?.readOnlyHint ?? false,
      destructive: tool.annotations?.destructiveHint ?? false,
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
    const scope = this.access();
    const before = this.workspace.snapshot();
    const records = this.records();
    const { reply, puts } = this.answer(body, structuredClone(records), this.now(), ids);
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
    const change = stage(before, scope, puts);
    if (!change || isError) return refused;
    const destinations = review(before, scope, puts, change);
    if (destinations === null) return refused;
    const destructive = spec?.destructive ?? false;
    const summary = text.split("\n")[0] ?? call.name;
    const notes = change.tasks?.put?.flatMap((task) =>
      task.notes && task.notes !== before.tasks.find((current) => current.id === task.id)?.notes
        ? [task.notes]
        : []
    );
    const proposal = {
      tool: call.name,
      summary,
      count: puts.length,
      destructive,
      destinations,
      notes,
    };
    if (!(await confirm(proposal))) {
      return {
        result: { id: call.id, text: "The person declined this change.", isError: true },
        action: { at: this.now(), tool: call.name, summary, applied: false },
      };
    }
    const latest = this.workspace.snapshot();
    if (KINDS.some((kind) => before[kind] !== latest[kind])) return refused;
    const checked = review(latest, this.access(), puts, change);
    if (JSON.stringify(checked) !== JSON.stringify(destinations)) return refused;
    await this.workspace.applyTools(HELPER_LABEL, change);
    return {
      result: { id: call.id, text, isError, applied: true },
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
    if (put.kind === "projects" && put.data && !before.projects.some((row) => row.id === put.id)) {
      const project = put.data as Snapshot["projects"][number];
      put.data = { ...project, account: project.account ?? scope.source.id };
    }
    const rows = change[put.kind] ?? { put: [], delete: [] };
    change[put.kind] = rows;
    if (put.data == null) rows.delete.push(put.id);
    else rows.put.push(put.data);
  }
  return change as Change;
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
    if ((exists || !put.data) && !old[kind].some((row) => row.id === put.id)) return null;
    if (put.data && !next[kind].some((row) => row.id === put.id)) return null;
    for (const snapshot of [old, next]) {
      const target = locationOf(snapshot, kind, put.id, scope);
      if (target) destinations.add(target);
    }
  }
  return [...destinations];
}

// Deleting these also rewrites their dependents. Never orphan invisible rows.
function completeDeletionScope(before: Snapshot, old: Snapshot, change: Change): boolean {
  if (change.labels?.delete?.length && old.tasks.length !== before.tasks.length) return false;
  return !change.projects?.delete?.length || old.projects.length === before.projects.length;
}

function locationOf(snapshot: Snapshot, kind: Kind, id: string, scope: Scope): string | undefined {
  const row = snapshot[kind].find((item) => item.id === id) as
    | { projectId?: string; taskId?: string }
    | undefined;
  if (!row) return;
  const list =
    kind === "projects"
      ? id
      : (row.projectId ?? snapshot.tasks.find((task) => task.id === row.taskId)?.projectId);
  const project = snapshot.projects.find((item) => item.id === list);
  if (!project) return "Labels and Filters";
  const owner = scope.accounts.find((account) => account.id === project.account);
  const role = projectShare(scope.accounts, project)?.role;
  return [owner?.name ?? "Local", project.name, role ? `Shared (${role})` : undefined]
    .filter(Boolean)
    .join(" · ");
}
