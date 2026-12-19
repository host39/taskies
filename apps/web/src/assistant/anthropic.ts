// Anthropic (Claude) through the official SDK, straight from the app. Browsers need the SDK's
// direct browser access opt-in; the key is the person's own and stays on their device.

import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaToolUnion,
} from "@anthropic-ai/sdk/resources/beta/messages";
import {
  type Provider,
  ProviderError,
  type Reply,
  type Request,
  type Stop,
  type ToolCall,
  type Turn,
} from "@web/assistant/types";

/** Models that take server-side fallbacks when a safety check declines a request. */
const FALLBACK_MODELS = [
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
];

function assistantMessage(turn: Extract<Turn, { role: "assistant" }>): BetaMessageParam | null {
  if (turn.raw?.kind === "anthropic") {
    return { role: "assistant", content: turn.raw.content as BetaContentBlockParam[] };
  }
  const content: BetaContentBlockParam[] = [];
  if (turn.text) content.push({ type: "text", text: turn.text });
  for (const call of turn.calls) {
    content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
  }
  return content.length > 0 ? { role: "assistant", content } : null;
}

function messages(turns: Turn[]): BetaMessageParam[] {
  const result: BetaMessageParam[] = [];
  for (const turn of turns) {
    if (turn.role === "user") {
      result.push({ role: "user", content: turn.text });
    } else if (turn.role === "assistant") {
      const message = assistantMessage(turn);
      if (message) result.push(message);
    } else {
      result.push({
        role: "user",
        content: turn.results.map((item) => ({
          type: "tool_result" as const,
          tool_use_id: item.id,
          content: item.text,
          is_error: item.isError,
        })),
      });
    }
  }
  return result;
}

function stop(reason: string | null, calls: ToolCall[]): Stop {
  if (reason === "refusal") return "refused";
  if (reason === "max_tokens") return "truncated";
  return calls.length > 0 ? "tools" : "done";
}

/** A provider error the person can act on, from the SDK's typed errors. */
function explain(error: unknown): Error {
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError("Anthropic did not accept the API key.");
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new ProviderError("Anthropic does not know this model. Check its name.");
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError("Anthropic is rate limiting this key. Try again in a moment.");
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ProviderError(
      "Could not reach Anthropic. Check the connection and use its final base URL."
    );
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(`Anthropic answered with an error (${error.status ?? "no status"}).`);
  }
  return new ProviderError("Anthropic did not return a usable response.");
}

export class AnthropicProvider implements Provider {
  private readonly client: Anthropic;

  constructor(
    key: string,
    private readonly model: string,
    baseUrl?: string,
    fetcher?: typeof fetch
  ) {
    this.client = new Anthropic({
      apiKey: key,
      baseURL: baseUrl || undefined,
      fetch: fetcher,
      dangerouslyAllowBrowser: true,
      fetchOptions: { redirect: "error" },
      logLevel: "off",
      openTelemetry: false,
    });
  }

  async reply(request: Request): Promise<Reply> {
    const tools: BetaToolUnion[] = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    }));
    const fallback = FALLBACK_MODELS.includes(this.model);
    try {
      const stream = this.client.beta.messages.stream(
        {
          model: this.model,
          max_tokens: 16000,
          system: request.system,
          tools,
          messages: messages(request.turns),
          ...(fallback
            ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
            : {}),
        },
        { signal: request.signal }
      );
      if (request.onText) stream.on("text", request.onText);
      const message = await stream.finalMessage();
      let text = "";
      const calls: ToolCall[] = [];
      for (const block of message.content) {
        if (block.type === "text") text += block.text;
        else if (block.type === "tool_use") {
          calls.push({ id: block.id, name: block.name, input: block.input });
        }
      }
      const result = stop(message.stop_reason, calls);
      return {
        text,
        // A truncated or declined turn's tool calls may be incomplete: never run them.
        calls: result === "tools" ? calls : [],
        stop: result,
        // Replayed only when complete: a cut-off tool call without its result is refused.
        raw:
          result === "done" || result === "tools"
            ? { kind: "anthropic", content: message.content }
            : undefined,
      };
    } catch (error) {
      throw explain(error);
    }
  }
}
