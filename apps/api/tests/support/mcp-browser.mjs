// A throwaway OAuth client and real Chromium profile. Only the identity provider is mocked.
// Drive form controls over Chromium's private pipe. Never set request headers for the browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "./mcp-client.mjs";

const base = process.argv[2];
assert.equal(new URL(base).hostname, "127.0.0.1");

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
  // The provider returns a device-only user first, then a server-openable account.
  for (const deviceOnly of [true, false]) {
    await send("Page.navigate", { url: address }, sessionId);
    for (;;) {
      const expression = `(() => {
        if (location.origin !== ${JSON.stringify(base)} || location.pathname !== "/authorize") return false;
        const form = document.querySelector('form[action="/authorize"]');
        if (!form || document.readyState === "loading") return false;
        if (form.elements.secret || document.querySelector('[role=alert]')) return "error";
        form.querySelector("button[value=provider]").click();
        return true;
      })()`;
      const { result } = await send("Runtime.evaluate", { expression }, sessionId);
      assert.notEqual(result.value, "error", "Unexpected hosted sign-in form");
      if (result.value === true) break;
      await delay(100);
    }
    if (deviceOnly) {
      for (;;) {
        const expression = `(() => {
          if (location.origin !== ${JSON.stringify(base)} || location.pathname !== "/callback") return false;
          if (document.readyState === "loading") return false;
          if (document.querySelector("form")) return "error";
          return document.querySelector("[role=alert]")?.textContent || "error";
        })()`;
        const { result } = await send("Runtime.evaluate", { expression }, sessionId);
        if (result.value) {
          assert.match(result.value, /End-to-End Encrypted Accounts.*taskies-mcp.*stdio/);
          break;
        }
        await delay(100);
      }
    }
  }
}

async function run(browser, callback) {
  const tool = await connect(base, callback, (url) => signIn(browser, url));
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
