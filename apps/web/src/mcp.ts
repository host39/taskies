// AI apps on this computer (`docs/mcp.md`, "Desktop"). The desktop app listens on 127.0.0.1 and
// forwards each MCP request here as an `mcp-request` event; this runs the shared tools
// (`@taskies/wasm/tools`) against the workspace, stores their writes like any edit (undo, sync
// outbox), and answers with the `mcp_reply` command. On or off is kept on this device only.

import { log } from "@web/logging";
import { KINDS, type Snapshot } from "@web/store/types";
import type { Workspace } from "@web/workspace/workspace";

/** One record the tools read; the same shape as `ToolRecord` in `@taskies/wasm/tools`. */
export type McpRecord = { kind: string; id: string; data: unknown };

/** What the tools answer: the JSON-RPC reply (`null` for a notification) and the writes. */
export type McpAnswer = {
  reply: unknown;
  puts: { kind: string; id: string; data: unknown; updatedAt: number }[];
};

/** `answerMcp` of `@taskies/wasm/tools`, injected so tests can run without the app. */
export type Answer = (body: string, records: McpRecord[], now: number, ids: string[]) => McpAnswer;

/** Where the server listens and the command that starts the stdio bridge. */
export type McpServer = { port: number; token: string; command: string };

/** The undo label of changes made by an AI app. */
export const MCP_LABEL = "Changed by an AI app";

/** Fresh ids handed to the tools for each request; one call creates at most a few records. */
const IDS = 64;

const KEY = "taskies.mcp";

/** Every row of the workspace as the tools read them. */
export function toRecords(snapshot: Snapshot): McpRecord[] {
  return KINDS.flatMap((kind) =>
    (snapshot[kind] as { id: string }[]).map((row) => ({ kind, id: row.id, data: row }))
  );
}

/** Answers one request body and stores what the tools wrote. Returns the reply to send. */
export async function respond(
  workspace: Workspace,
  body: unknown,
  answer: Answer,
  now = Date.now()
): Promise<unknown> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const ids = Array.from({ length: IDS }, () => crypto.randomUUID());
  const result = answer(text, toRecords(workspace.snapshot()), now, ids);
  if (result.puts.length > 0) await workspace.applyTools(MCP_LABEL, result.puts);
  return result.reply;
}

/** True when the person turned AI apps on, on this device. */
export function mcpEnabled(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  return storage.getItem(KEY) === "on";
}

function remember(on: boolean): void {
  if (on) localStorage.setItem(KEY, "on");
  else localStorage.removeItem(KEY);
}

let listening: Promise<() => void> | undefined;

/** Answers `mcp-request` events once, however often the server is started. */
function listenOnce(workspace: Workspace): Promise<() => void> {
  listening ??= (async () => {
    const [{ invoke }, { listen }, tools] = await Promise.all([
      import("@tauri-apps/api/core"),
      import("@tauri-apps/api/event"),
      import("@taskies/wasm/tools"),
    ]);
    await tools.loadTools();
    return listen<{ id: number; body: unknown }>("mcp-request", (event) => {
      const { id, body } = event.payload;
      respond(workspace, body, tools.answerMcp)
        .catch((error: unknown) => {
          log("warn", "web.mcp.request.failed", { error: String(error) });
          return internalError(body);
        })
        .then((reply) => invoke("mcp_reply", { id, reply }))
        .catch((error: unknown) => log("warn", "web.mcp.reply.failed", { error: String(error) }));
    });
  })();
  listening.catch(() => {
    listening = undefined;
  });
  return listening;
}

/** Starts the server and answers its requests. Safe to call again while it runs. */
export async function startMcp(workspace: Workspace): Promise<McpServer> {
  await listenOnce(workspace);
  const { invoke } = await import("@tauri-apps/api/core");
  const server = await invoke<McpServer>("mcp_start");
  remember(true);
  return server;
}

/** Stops the server; AI apps lose access until it is turned on again. */
export async function stopMcp(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const stop = listening;
  listening = undefined;
  (await stop)?.();
  remember(false);
  await invoke("mcp_stop");
}

/** A JSON-RPC internal error for a request whose changes could not be stored. */
function internalError(body: unknown): unknown {
  const id = (body as { id?: unknown } | null)?.id;
  if (id === undefined || Array.isArray(body)) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message: "Taskies could not save the change." },
  };
}

/** The client configuration for apps that start a command (Claude Desktop, most editors). */
export function clientConfig(server: McpServer): string {
  return JSON.stringify(
    { mcpServers: { taskies: { command: server.command, args: ["--mcp"] } } },
    null,
    2
  );
}
