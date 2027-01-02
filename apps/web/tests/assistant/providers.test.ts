import { expect, test } from "@rstest/core";
import { Providers } from "@web/assistant/providers";

const account = { id: "remote", url: "https://taskies.example/", token: "test-session" };

test("discovers the server provider and relays requests using only the Taskies session", async () => {
  const calls: [RequestInfo | URL, RequestInit | undefined][] = [];
  const providers = new Providers(async (input, init) => {
    calls.push([input, init]);
    if (!init?.method) {
      return Response.json({
        kind: "compatible",
        name: "Team AI",
        model: "model",
        apiKey: "unexpected-secret",
      });
    }
    const data = JSON.stringify({
      choices: [{ delta: { content: "Ready" }, finish_reason: "stop" }],
    });
    return new Response(`data: ${data}\n\ndata: [DONE]\n\n`);
  });

  await providers.refresh([account]);
  expect(providers.selected()).toEqual({
    id: account.id,
    kind: "compatible",
    name: "Team AI",
    model: "model",
  });
  await expect(
    providers.open().reply({ turns: [], system: "Test", tools: [] })
  ).resolves.toMatchObject({
    text: "Ready",
    stop: "done",
  });
  expect(
    calls.map(([url, init]) => [url, new Headers(init?.headers).get("authorization")])
  ).toEqual([
    ["https://taskies.example/api/v1/assistant", "Bearer test-session"],
    ["https://taskies.example/api/v1/assistant", "Bearer test-session"],
  ]);
  expect(calls[1][1]?.body).not.toContain("unexpected-secret");
  await providers.refresh([]);
  expect(providers.selected()).toBeUndefined();
  expect(() => providers.open()).toThrow("no AI helper configured");
});

test.each(["anthropic", "compatible"])("says why %s got no message", async (kind) => {
  const limit = "You have reached the hourly limit of the AI helper. Try again in 12 min.";
  const answers = [
    () => Response.json({ error: limit, code: "ASSISTANT_RATE_LIMITED" }, { status: 429 }),
    () => Response.json({ error: "Request body is too large." }, { status: 413 }),
    () => new Response("<html></html>", { status: 502 }),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ];
  const providers = new Providers(async (_input, init) =>
    init?.method
      ? (answers.shift()?.() ?? Response.error())
      : Response.json({ kind, name: "Anthropic", model: "test" })
  );
  await providers.refresh([account]);
  const reply = () => providers.open().reply({ turns: [], system: "Test", tools: [] });
  await expect(reply()).rejects.toThrow(limit);
  await expect(reply()).rejects.toThrow("This message is too long for the AI helper.");
  await expect(reply()).rejects.toThrow("The Taskies server answered with 502.");
  await expect(reply()).rejects.toThrow("Could not reach the Taskies server.");
  expect(answers).toEqual([]);
});

test("skips unavailable servers and ignores discovery after sign-out", async () => {
  const providers = new Providers(async (input) =>
    input === `${account.url}api/v1/assistant`
      ? new Response(null, { status: 204 })
      : Response.json({ kind: "anthropic", name: "Work AI", model: "test" })
  );
  const work = { id: "work", url: "https://work.example", token: "session" };
  await providers.refresh([account, work]);
  expect(providers.selected()?.id).toBe("work");
  const discovering = providers.refresh([work]);
  await providers.refresh([]);
  await discovering;
  expect(providers.selected()).toBeUndefined();
});

test("retries failed discovery for the same account and keeps a definite answer", async () => {
  let attempts = 0;
  const providers = new Providers(async () =>
    ++attempts === 1 ? new Response(null, { status: 503 }) : new Response(null, { status: 204 })
  );
  await providers.refresh([account]);
  await providers.refresh([account]);
  await providers.refresh([account]);
  expect(attempts).toBe(2);
  expect(providers.selected()).toBeUndefined();
});

test("keeps a working helper open while retrying another server", async () => {
  const providers = new Providers(async (input) =>
    input === `${account.url}api/v1/assistant`
      ? new Response(null, { status: 503 })
      : Response.json({ kind: "anthropic", name: "Work AI", model: "test" })
  );
  const work = { id: "work", url: "https://work.example", token: "session" };
  await providers.refresh([account, work]);
  const selected = providers.selected();
  expect(selected?.id).toBe("work");
  const retrying = providers.refresh([account, work]);
  expect(providers.isLoading()).toBe(false);
  expect(providers.selected()).toBe(selected);
  await retrying;
  expect(providers.selected()).toBe(selected);
});
