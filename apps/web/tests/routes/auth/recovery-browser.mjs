// Exercise the built recovery page against a loopback observer. The fixture stops at the reset
// request. Provider enrollment and session behavior are covered by the API tests.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { check, withPage } from "../../support/browser.mjs";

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
    if (pathname === "/api/auth/setup" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          data: {
            needsSetup: false,
            registration: "off",
            methods: ["password"],
            passwordRecovery: true,
          },
        })
      );
      return;
    }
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
    const path =
      pathname === "/auth/recover" || pathname === "/settings/accounts"
        ? "index.html"
        : pathname.slice(1);
    const asset = new URL(path, dist);
    if (!asset.href.startsWith(dist.href)) throw new Error("Outside the web fixture");
    const body = await readFile(asset);
    response.writeHead(200, { "Content-Type": types[extname(path)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});

// Fail on a missing build before starting the browser.
await readFile(new URL("index.html", dist));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await withPage(verify);
  await withPage(verifyResize);
} finally {
  server.closeAllConnections();
  server.close();
}

async function verifyResize({ page, send }) {
  const width = (width) =>
    send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const click = async (label) => {
    const button = `[...document.querySelectorAll("button")].find(
      button => button.textContent.trim() === ${JSON.stringify(label)} && !button.disabled
    )`;
    await check(label, () => page(`Boolean(${button})`));
    await page(`${button}.click()`);
  };
  const type = async (selector, text) => {
    const field = `document.querySelector(${JSON.stringify(selector)})`;
    await check(selector, () => page(`Boolean(${field})`));
    assert(await page(`${field}.focus(); document.activeElement === ${field}`));
    await send("Input.insertText", { text });
  };
  await width(1280);
  await send("Page.navigate", { url: `${origin}/settings/accounts?add=taskies` });
  await type('input[type="url"]', origin);
  await click("Next");
  await click("Forgot password?");
  const address = "resize@example.test";
  const field = 'input[type="email"]';
  await type(field, address);
  const value = `document.querySelector(${JSON.stringify(field)})?.value`;
  assert.equal(await page(value), address);
  for (const viewport of [390, 1280]) {
    await width(viewport);
    await check("the updated settings layout", () =>
      page(`Boolean(document.querySelector(".settings-panes")) === ${viewport > 767}`)
    );
    assert.equal(await page(value), address, "Resizing must preserve the recovery form");
  }
}

async function verify({ page, send }) {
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
}
