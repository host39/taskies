// Exercise the built recovery page against a loopback observer. The fixture stops at the reset
// request. Provider enrollment and session behavior are covered by the API tests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dist = new URL("../../../dist/", import.meta.url);
const token = "disposable-browser-recovery-proof";
const password = "disposable browser fixture password";
const reset = "/api/auth/password/reset";
const requests = [];
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Cache-Control", "no-store");
    if (pathname === reset && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Recovery fixture stops after its first request." }));
      return;
    }
    if (pathname === "/fixture") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>");
      return;
    }
    const path = pathname === "/auth/recover" ? "index.html" : pathname.slice(1);
    const asset = new URL(path, dist);
    if (!asset.href.startsWith(dist.href)) throw new Error("Outside the web fixture");
    const body = await readFile(asset);
    response.writeHead(200, { "Content-Type": types[extname(path)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});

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

async function check(label, predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

// Fail on a missing build before starting the browser.
await readFile(new URL("index.html", dist));
const profile = await mkdtemp(join(tmpdir(), "taskies-recovery-browser-"));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = spawn(
  process.env.CHROME_BIN || "chromium",
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    ...(process.env.CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);
const closed = new Promise((resolve) => browser.once("close", resolve));
const deadline = setTimeout(() => browser.kill(), 30_000);

try {
  const call = protocol(browser);
  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params = {}) => call(method, params, sessionId);
  const page = async (expression) =>
    (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  const waiting = {
    server: origin,
    email: "recovery@example.test",
    expiresAt: Date.now() + 60_000,
  };
  await send("Page.navigate", { url: `${origin}/fixture` });
  await check("the fixture origin", () =>
    page(`location.href === ${JSON.stringify(`${origin}/fixture`)}`)
  );
  await page(
    `localStorage.setItem("taskies.password-recovery", ${JSON.stringify(JSON.stringify(waiting))})`
  );
  await send("Page.navigate", { url: `${origin}/auth/recover#token=${token}` });
  const form = `document.querySelector('form[aria-label="Choose a New Password"]')`;
  await check("the recovery form", () => page(`Boolean(${form})`));
  assert.equal(await page("location.href"), `${origin}/auth/recover`);
  assert.equal(requests.length, 0, "Opening the link must not request a password reset");
  await page(`document.addEventListener('submit', () => performance.mark('recovery-submit'), {
    capture: true, once: true
  })`);

  for (const index of [0, 1]) {
    const field = `(${form}).querySelectorAll('input[type=password]')[${index}]`;
    assert(await page(`${field}.focus(); document.activeElement === ${field}`));
    await send("Input.insertText", { text: password });
  }
  assert.equal(requests.length, 0, "Entering the password must not request a reset");
  await page(`(${form}).querySelector('button[type=submit]').click()`);
  await check("a password reset request after submitting", () => requests.length > 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { token });
  const timing = `performance.getEntriesByName(${JSON.stringify(origin + reset)}, 'resource')`;
  await check("the completed reset request", () => page(`${timing}.length === 1`));
  assert(
    await page(
      `${timing}[0].startTime >= performance.getEntriesByName('recovery-submit')[0].startTime`
    ),
    "The browser must start the reset request after the submit event"
  );
  process.stdout.write(
    "Recovery link fragment cleared and reset requested only after submission.\n"
  );
} finally {
  clearTimeout(deadline);
  browser.kill();
  await closed;
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
