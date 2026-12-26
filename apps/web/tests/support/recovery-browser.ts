// Same-origin deployment in front of this checkout's built web app and live API.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { extname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { apiRoutes } from "@taskies/contracts";

export const origin = "http://127.0.0.1:5590";
const types: Record<string, string> = {
  ".js": "text/javascript",
  ".html": "text/html",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

export async function serveRecovery() {
  let resets = 0;
  let enrollments = 0;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", origin).pathname;
    if (path.startsWith("/api/")) {
      if (path === apiRoutes.passwordReset) resets++;
      if (path === apiRoutes.opaqueEnrollStart) enrollments++;
      const api = request(
        {
          hostname: "127.0.0.1",
          port: 5591,
          path: req.url,
          method: req.method,
          headers: req.headers,
          agent: false,
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 500, { ...reply.headers, connection: "close" });
          reply.pipe(res);
        }
      );
      api.on("error", () => res.writeHead(502).end());
      req.pipe(api);
      return;
    }
    const file = path === "/auth/recover" || path === "/auth/enroll" ? "index.html" : path;
    try {
      const body = await readFile(join("dist", file));
      res
        .writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" })
        .end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(5590, "127.0.0.1");
  await once(server, "listening");
  return {
    resets: () => resets,
    enrollments: () => enrollments,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

// A new profile, no stored target or account. Never print CDP payloads or the proof.
export async function completeLink(link: URL, password: string, submissions: () => number) {
  assert(link.origin === origin && ["/auth/recover", "/auth/enroll"].includes(link.pathname));
  const isEnrollment = link.pathname === "/auth/enroll";
  const fragment = new URLSearchParams(link.hash.slice(1));
  assert((isEnrollment ? fragment : link.searchParams).get("server") === origin);
  const proof = fragment.get("token");
  assert(proof);
  const profile = await mkdtemp(join(process.env.TMPDIR ?? "", "clean-browser-"));
  const success = isEnrollment ? "Password set." : "Password changed.";
  const guidance = isEnrollment
    ? "Encrypted data requires an existing unlock method"
    : "Your encrypted data stays in place.";
  const browser = spawn(
    process.env.CHROME_BIN ?? "chromium",
    [
      "--headless",
      "--no-first-run",
      "--disable-background-networking",
      "--remote-debugging-pipe",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      ...(process.env.CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
  );
  const input = browser.stdio[3] as Writable;
  const output = browser.stdio[4] as Readable;
  let sequence = 0,
    buffer = "";
  const pending = new Map<number, (packet: Record<string, unknown>) => void>();
  output.setEncoding("utf8").on("data", (chunk) => {
    const packets = (buffer + chunk).split("\0");
    buffer = packets.pop() ?? "";
    for (const packet of packets) {
      const message = JSON.parse(packet);
      pending.get(message.id)?.(message.result);
      pending.delete(message.id);
    }
  });
  const call = async (method: string, params: object, sessionId?: unknown) => {
    const id = ++sequence;
    const answer = new Promise<Record<string, unknown>>((resolve) => pending.set(id, resolve));
    input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    const result = await answer;
    assert(result, `Chromium failed at ${method}`);
    return result;
  };
  try {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const send = (method: string, params: object) => call(method, params, sessionId);
    const page = async (expression: string) => {
      const { result } = await send("Runtime.evaluate", { expression, returnByValue: true });
      return (result as { value?: boolean }).value;
    };
    const wait = async (expression: string, label: string) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        if (await page(expression)) return;
        await pause(100);
      }
      throw new Error(label);
    };
    const before = submissions();
    await send("Page.navigate", { url: link.href });
    await wait(
      `location.origin===${JSON.stringify(origin)} && !location.hash && !location.search &&
      document.querySelectorAll('input[autocomplete=new-password]').length===2`,
      "Missing clean-browser form"
    );
    assert(submissions() === before);
    const privateProof = `![localStorage,sessionStorage].some(store=>JSON.stringify(store).includes(${JSON.stringify(proof)}))`;
    assert(await page(privateProof));
    for (let i = 0; i < 2; i++) {
      assert(
        await page(
          `location.origin===${JSON.stringify(origin)} && (document.querySelectorAll('input[autocomplete=new-password]')[${i}].focus(),true)`
        )
      );
      await send("Input.insertText", { text: password });
    }
    await page("document.querySelector('button[type=submit]').click()");
    await wait(
      `document.body.textContent.includes(${JSON.stringify(success)}) &&
        document.body.textContent.includes(${JSON.stringify(guidance)})`,
      "Missing success and vault guidance"
    );
    assert(submissions() === before + 1);
    assert(await page(privateProof));
  } finally {
    browser.kill();
    if (browser.exitCode === null && !browser.signalCode) await once(browser, "exit");
  }
}
