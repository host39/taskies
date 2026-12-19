import { describe, expect, test } from "@rstest/core";
import { OpenAiProvider, toMessages } from "@web/assistant/openai";
import { ProviderError } from "@web/assistant/types";

function sse(chunks: unknown[]): Response {
  const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("OpenAI-compatible provider", () => {
  test("streams text and joins tool call fragments", async () => {
    let sent: { url: string; body: Record<string, unknown>; auth: string | null } | undefined;
    const provider = new OpenAiProvider(
      "k",
      "m",
      "http://local/v1/",
      "Local",
      async (input, init) => {
        expect(init?.redirect).toBe("error");
        sent = {
          url: String(input),
          body: JSON.parse(String(init?.body)),
          auth: new Headers(init?.headers).get("authorization"),
        };
        return sse([
          { choices: [{ delta: { content: "Look" } }] },
          { choices: [{ delta: { content: "ing" } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "c1", function: { name: "get_task", arguments: '{"id":' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"t1"}' } }] } }],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
      }
    );
    let streamed = "";
    const reply = await provider.reply({
      system: "s",
      turns: [{ role: "user", text: "hi" }],
      tools: [
        {
          name: "get_task",
          description: "d",
          inputSchema: { type: "object" },
          readOnly: true,
          destructive: false,
        },
      ],
      onText: (delta) => {
        streamed += delta;
      },
    });
    expect(sent?.url).toBe("http://local/v1/chat/completions");
    expect(sent?.auth).toBe("Bearer k");
    expect(sent?.body.tools).toHaveLength(1);
    expect(streamed).toBe("Looking");
    expect(reply).toEqual({
      text: "Looking",
      calls: [{ id: "c1", name: "get_task", input: { id: "t1" } }],
      stop: "tools",
    });
  });

  test("a self-hosted server needs no key, and errors say what to fix", async () => {
    const provider = new OpenAiProvider(
      "",
      "m",
      "http://local/v1",
      "Local",
      async (_input, init) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(JSON.stringify({ error: { message: "model not found" } }), {
          status: 404,
        });
      }
    );
    const failure = provider.reply({ system: "s", turns: [], tools: [] });
    await expect(failure).rejects.toBeInstanceOf(ProviderError);
    await expect(failure).rejects.toThrow("does not know this model or URL");
  });

  test("does not reflect the provider's error body in chat", async () => {
    const provider = new OpenAiProvider(
      "fixture-key",
      "m",
      "https://provider.example/v1",
      "Provider",
      async () =>
        Response.json({ error: { message: "unexpected header fixture-key" } }, { status: 500 })
    );
    await expect(provider.reply({ system: "s", turns: [], tools: [] })).rejects.toThrow(
      /^Provider answered with 500\.$/
    );
  });

  test("tool results become tool messages after the call", () => {
    const messages = toMessages("s", [
      { role: "user", text: "hi" },
      { role: "assistant", text: "", calls: [{ id: "c1", name: "get_today", input: {} }] },
      { role: "tools", results: [{ id: "c1", text: "Today: 0", isError: false }] },
    ]);
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
  });

  test("does not interpret a non-stream response as a model reply", async () => {
    const provider = new OpenAiProvider(
      "",
      "m",
      "http://local/v1",
      "Local",
      async () =>
        new Response("<html><title>Server home</title></html>", {
          headers: { "content-type": "text/html" },
        })
    );
    await expect(provider.reply({ system: "s", turns: [], tools: [] })).resolves.toEqual({
      text: "",
      calls: [],
      stop: "truncated",
    });
  });

  test("discards tool calls from a stream that closes before completion", async () => {
    const chunk = {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: "add_task", arguments: '{"title":"Draft"}' } },
            ],
          },
        },
      ],
    };
    const provider = new OpenAiProvider(
      "",
      "m",
      "http://local/v1",
      "Local",
      async () =>
        new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
    );
    await expect(provider.reply({ system: "s", turns: [], tools: [] })).resolves.toEqual({
      text: "",
      calls: [],
      stop: "truncated",
    });
  });
});
