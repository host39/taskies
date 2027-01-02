// A fresh Chromium profile for each check of the built web app.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function protocol(browser) {
  let sequence = 0;
  let buffer = "";
  let stopped;
  const pending = new Map();
  const stop = (error) => {
    stopped ??= error;
    for (const request of pending.values()) request.reject(stopped);
    pending.clear();
  };
  browser.once("error", stop);
  browser.once("close", () => stop(new Error("Chromium closed")));
  browser.stdio[3].once("error", stop);
  browser.stdio[4].once("error", stop);
  browser.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    const packets = (buffer + chunk).split("\0");
    buffer = packets.pop();
    for (const packet of packets) {
      const reply = JSON.parse(packet);
      pending.get(reply.id)?.resolve(reply);
      pending.delete(reply.id);
    }
  });
  return async (method, params = {}, sessionId) => {
    if (stopped) throw stopped;
    const id = ++sequence;
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    const reply = await result;
    assert(!reply.error, `Chromium could not run ${method}`);
    return reply.result;
  };
}

export async function check(label, predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

export async function withPage(run, timeoutMs = 30_000, browserArgs = []) {
  const profile = await mkdtemp(join(tmpdir(), "taskies-browser-"));
  const browser = spawn(
    process.env.CHROME_BIN || "chromium",
    [
      "--headless",
      "--no-first-run",
      "--disable-background-networking",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      ...(process.env.CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
      ...browserArgs,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
  );
  const closed = new Promise((resolve) => browser.once("close", resolve));
  const deadline = setTimeout(() => browser.kill("SIGKILL"), timeoutMs);

  try {
    const call = protocol(browser);
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params = {}) => call(method, params, sessionId);
    const page = async (expression) =>
      (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    await run({ page, send });
  } finally {
    browser.kill();
    await closed;
    clearTimeout(deadline);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
