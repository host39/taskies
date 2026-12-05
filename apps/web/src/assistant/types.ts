// The AI helper (`docs/assistant.md`): a chat that reads and changes tasks with the same tools as
// MCP, through an AI provider the person picks and pays for. These types are shared by the
// provider adapters, the tool runner and the UI.

/** Which API a provider speaks. `compatible` is any OpenAI-compatible server (Ollama, vLLM). */
export type ProviderKind = "anthropic" | "openai" | "compatible";

/** A provider the person added. The key is not here: it is kept with the device's secrets. */
export type ProviderConfig = {
  id: string;
  kind: ProviderKind;
  name: string;
  model: string;
  /** The API's base URL; required for `compatible`, optional for the others. */
  baseUrl?: string;
};

/** A tool as the model sees it (from the MCP `tools/list`). */
export type ToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
};

/** A tool call the model asked for. */
export type ToolCall = { id: string; name: string; input: unknown };

/** What a tool call gave back to the model. */
export type ToolResult = { id: string; text: string; isError: boolean };

/** One step of a conversation, in a form every provider can replay. */
export type Turn =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      calls: ToolCall[];
      /** The provider's own message, replayed as is to the same kind (Anthropic thinking). */
      raw?: { kind: ProviderKind; content: unknown };
    }
  | { role: "tools"; results: ToolResult[] };

/** Why the model stopped: done, wants tools, declined, or ran out of room. */
export type Stop = "done" | "tools" | "refused" | "truncated";

/** One model reply. */
export type Reply = {
  text: string;
  calls: ToolCall[];
  stop: Stop;
  raw?: { kind: ProviderKind; content: unknown };
};

/** One request to a model: the system prompt, the conversation and the tools. */
export type Request = {
  system: string;
  turns: Turn[];
  tools: ToolSpec[];
  /** Called with each piece of text as it streams in. */
  onText?: (delta: string) => void;
  signal?: AbortSignal;
};

/** An AI provider: sends a conversation and streams back one reply. */
export interface Provider {
  reply(request: Request): Promise<Reply>;
}

/** A provider failure with a message the person can act on. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}
