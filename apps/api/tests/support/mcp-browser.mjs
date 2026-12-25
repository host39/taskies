// A throwaway OAuth client and real Chromium profile. Only the identity provider is mocked.
// Drive form controls over Chromium's private pipe. Never set request headers for the browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const base = process.argv[2];
const secret = process.env.TEST_RECOVERY;
delete process.env.TEST_RECOVERY;
assert(secret && new URL(base).hostname === "127.0.0.1");

async function post(path, body, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (!(body instanceof URLSearchParams)) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(body);
  }
  const response = await fetch(base + path, { method: "POST", headers, body, redirect: "error" });
  assert(response.ok, `${path} returned ${response.status}`);
  return response.json();
}

function protocol(browser) {
  const input = browser.stdio[3];
  const output = browser.stdio[4];
  let sequence = 0;
  let buffer = "";
  const pending = new Map();
  output.setEncoding("utf8").on("data", (chunk) => {
    const packets = (buffer + chunk).split("\0");
    buffer = packets.pop();
    for (const packet of packets) {
      const reply = JSON.parse(packet);
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  });
  return async (method, params = {}, sessionId) => {
    const id = ++sequence;
    const result = new Promise((resolve) => pending.set(id, resolve));
    input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    const reply = await result;
    assert(!reply.error, `Chrome could not run ${method}`);
    return reply.result;
  };
}

async function signIn(browser, address) {
  const send = protocol(browser);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.navigate", { url: address }, sessionId);
  for (const [action, submit] of [
    ["/authorize", 'form.querySelector("button[value=provider]").click()'],
    ["/unlock", `form.elements.secret.value = ${JSON.stringify(secret)}; form.requestSubmit()`],
  ]) {
    // Navigation through the provider replaces the execution context. Wait for the intended
    // form on the hosted origin before entering anything, without relying on fixed load times.
    for (;;) {
      const expression = `(() => {
        if (location.origin !== ${JSON.stringify(base)}) return false;
        const form = document.querySelector('form[action="${action}"]');
        if (document.querySelector('[role=alert]')) return "error";
        if (!form || document.readyState === "loading") return false;
        ${submit};
        return true;
      })()`;
      const { result } = await send("Runtime.evaluate", { expression }, sessionId);
      assert(result.value !== "error", `Hosted MCP rejected the ${action} step`);
      if (result.value === true) break;
      await delay(100);
    }
  }
}

async function run(browser, callback) {
  callback.listen(0, "127.0.0.1");
  await once(callback, "listening");
  const redirect = `http://127.0.0.1:${callback.address().port}/callback`;
  const { client_id } = await post("/register", {
    client_name: "Browser test",
    redirect_uris: [redirect],
  });
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const params = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    state,
    response_type: "code",
    resource: `${base}/mcp`,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const returned = once(callback, "request");
  await signIn(browser, `${base}/authorize?${params}`);
  const [request] = await returned;
  const { pathname, searchParams } = new URL(request.url, redirect);
  assert.equal(pathname, "/callback");
  assert.equal(searchParams.get("state"), state);
  assert.equal(searchParams.get("iss"), base);
  assert(searchParams.has("code"));
  const { access_token } = await post(
    "/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id,
      redirect_uri: redirect,
      code: searchParams.get("code"),
      code_verifier: verifier,
    })
  );
  assert(access_token);
  const tool = async (id, name, args) => {
    const answer = await post(
      "/mcp",
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      },
      access_token
    );
    assert.equal(answer.result?.isError, false, name);
    return answer.result.structuredContent;
  };
  const { project } = await tool(1, "add_project", { name: "Browser checks" });
  await tool(2, "add_task", { text: "Check the browser", projectId: project.id });
  const { tasks } = await tool(3, "search_tasks", { text: "browser" });
  assert.equal(tasks[0]?.projectId, project.id);
  assert.equal(tasks[0]?.title, "Check the browser");
}

const profile = await mkdtemp(join(tmpdir(), "taskies-mcp-browser-"));
const callback = createServer((_request, response) => response.end("Connected"));
const browser = spawn(
  process.env.CHROME_BIN || "chromium",
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);
const closed = once(browser, "close");
const timer = AbortSignal.timeout(90000);
try {
  await Promise.race([
    run(browser, callback),
    closed.then(() => {
      throw new Error("Chrome closed before sign-in");
    }),
    once(timer, "abort").then(() => {
      throw new Error("Browser sign-in timed out");
    }),
  ]);
} finally {
  callback.close();
  callback.closeAllConnections();
  browser.kill();
  await closed;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
