// Typed entry point to the MCP tools compiled to WebAssembly (`docs/mcp.md`, "Desktop"). It is a
// module of its own, separate from the domain in `index.ts`: only the desktop app loads it, and
// only while AI apps are on. Call `loadTools()` before `answerMcp`; after that it is synchronous
// and pure, and the caller stores the writes it returns.

import init, * as wasm from "#pkg/taskies_tools_wasm.js";

/** What `loadTools` accepts: nothing in the browser, or the module's bytes in tests. */
export type ToolsSource = Parameters<typeof init>[0];

/** One record on the device: the synced kind, the id, and the document (`null` once deleted). */
export type ToolRecord = {
  kind: string;
  id: string;
  data: unknown;
  /** Sync metadata marking a project owned by someone else. */
  joined?: boolean;
};

/** A write a tool asks for: the new document, or `null` to delete the record. */
export type ToolPut = { kind: string; id: string; data: unknown; updatedAt: number };

/** The JSON-RPC answer to send back (`null` for a notification) and the writes to store. */
export type McpAnswer = { reply: unknown; puts: ToolPut[] };

let loading: Promise<unknown> | undefined;

export function loadTools(source?: ToolsSource): Promise<unknown> {
  loading ??= init(source);
  return loading;
}

/**
 * Answers a JSON-RPC body (one message or a batch) from an MCP client against `records`.
 * `ids` are fresh ids for anything the tools create; pass more than one call can use.
 * Scoped callers use `localInbox: false` when their records omit the device Inbox.
 */
export function answerMcp(
  body: string,
  records: ToolRecord[],
  now: number,
  ids: string[],
  options?: { localInbox?: boolean }
): McpAnswer {
  return wasm.answer(body, records, now, ids, options?.localInbox) as McpAnswer;
}
