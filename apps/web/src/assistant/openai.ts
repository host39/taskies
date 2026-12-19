// OpenAI and OpenAI-compatible servers (Ollama, vLLM, LM Studio, llama.cpp, LocalAI) through the
// Chat Completions API with streaming. A self-hosted server may need no key.

import {
  type Provider,
  ProviderError,
  type Reply,
  type Request,
  type Stop,
  type ToolCall,
  type Turn,
} from "@web/assistant/types";

export const OPENAI_URL = "https://api.openai.com/v1";

type Message =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

type Delta = {
  content?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
};

type Chunk = { choices?: { delta?: Delta; finish_reason?: string | null }[] };

export function toMessages(system: string, turns: Turn[]): Message[] {
  const result: Message[] = [{ role: "system", content: system }];
  for (const turn of turns) {
    if (turn.role === "user") result.push({ role: "user", content: turn.text });
    else if (turn.role === "assistant") {
      result.push({
        role: "assistant",
        content: turn.text || null,
        ...(turn.calls.length > 0
          ? {
              tool_calls: turn.calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      for (const item of turn.results) {
        result.push({ role: "tool", tool_call_id: item.id, content: item.text });
      }
    }
  }
  return result;
}

/** Reads a server-sent event stream and hands each `data:` payload to `onData`. */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line.startsWith("data:")) onData(line.slice(5).trim());
      end = buffer.indexOf("\n");
    }
  }
  if (buffer.trim().startsWith("data:")) onData(buffer.trim().slice(5).trim());
}

type Streamed = {
  text: string;
  reason: string | null;
  finished: boolean;
  pending: { id: string; name: string; args: string }[];
};

/** Adds one streamed chunk to the reply so far. */
function absorb(state: Streamed, data: string, onText?: (delta: string) => void): void {
  if (data === "[DONE]") {
    state.finished = true;
    return;
  }
  let chunk: Chunk;
  try {
    chunk = JSON.parse(data) as Chunk;
  } catch {
    return;
  }
  const choice = chunk.choices?.[0];
  if (!choice) return;
  if (choice.finish_reason) state.reason = choice.finish_reason;
  const delta = choice.delta;
  if (delta?.content) {
    state.text += delta.content;
    onText?.(delta.content);
  }
  for (const call of delta?.tool_calls ?? []) {
    const slot = state.pending[call.index] ?? { id: "", name: "", args: "" };
    state.pending[call.index] = slot;
    if (call.id) slot.id = call.id;
    if (call.function?.name) slot.name += call.function.name;
    if (call.function?.arguments) slot.args += call.function.arguments;
  }
}

function stop(reason: string | null, calls: ToolCall[]): Stop {
  if (reason === "length") return "truncated";
  if (reason === "content_filter") return "refused";
  return calls.length > 0 ? "tools" : "done";
}

function finishReply(state: Streamed): Reply {
  const { text, reason, pending } = state;
  if (!state.finished && reason === null) {
    return { text, calls: [], stop: "truncated" };
  }

  const calls: ToolCall[] = [];
  for (const [index, slot] of pending.entries()) {
    if (!slot?.name) continue;
    let input: unknown;
    try {
      input = slot.args ? JSON.parse(slot.args) : {};
    } catch {
      // A cut-off call: treat the reply as truncated and run nothing.
      return { text, calls: [], stop: "truncated" };
    }
    calls.push({ id: slot.id || `call-${index}`, name: slot.name, input });
  }
  const result = stop(reason, calls);
  return { text, calls: result === "tools" ? calls : [], stop: result };
}

async function failure(response: Response, name: string): Promise<ProviderError> {
  let detail = "";
  try {
    const body = (await response.json()) as { error?: { message?: string } | string };
    detail = typeof body.error === "string" ? body.error : (body.error?.message ?? "");
  } catch {
    // Not JSON: the status says enough.
  }
  if (response.status === 401 || response.status === 403) {
    return new ProviderError(`${name} did not accept the API key.`);
  }
  if (response.status === 404) {
    return new ProviderError(`${name} does not know this model or URL. ${detail}`.trim());
  }
  if (response.status === 429) {
    return new ProviderError(`${name} is rate limiting this key. Try again in a moment.`);
  }
  return new ProviderError(`${name} answered with ${response.status}. ${detail}`.trim());
}

export class OpenAiProvider implements Provider {
  constructor(
    private readonly key: string,
    private readonly model: string,
    private readonly baseUrl: string,
    private readonly name: string,
    private readonly fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)
  ) {}

  private body(request: Request): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      stream: true,
      messages: toMessages(request.system, request.turns),
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }));
    }
    return body;
  }

  async reply(request: Request): Promise<Reply> {
    const url = `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: "POST",
        signal: request.signal,
        headers: {
          "content-type": "application/json",
          ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
        },
        body: JSON.stringify(this.body(request)),
      });
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError") throw error;
      throw new ProviderError(
        `Could not reach ${this.name}. Check the URL, and that it allows requests from this app.`
      );
    }
    if (!response.ok || !response.body) throw await failure(response, this.name);

    const state: Streamed = { text: "", reason: null, finished: false, pending: [] };
    await readEvents(response.body, (data) => absorb(state, data, request.onText));
    return finishReply(state);
  }
}
