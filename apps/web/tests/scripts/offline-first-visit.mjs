import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { check, withPage } from "../support/browser.mjs";

const dist = new URL("../../dist/", import.meta.url);
const types = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};
const routes = new Set(["/", "/inbox", "/settings"]);
let offline = false;
const server = createServer(async (request, response) => {
  if (offline) {
    response.writeHead(503).end();
    return;
  }
  const { pathname } = new URL(request.url, "http://127.0.0.1");
  const file = new URL(routes.has(pathname) ? "index.html" : pathname.slice(1), dist);
  try {
    assert.ok(file.href.startsWith(dist.href));
    const content = await readFile(file);
    response
      .writeHead(200, {
        "Content-Type": types[extname(file.pathname)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      })
      .end(content);
  } catch {
    response.writeHead(404).end();
  }
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await withPage(async ({ page, send }) => {
    await send("Page.navigate", { url: `${origin}/inbox` });
    await check("the Inbox view", () =>
      page('document.querySelector("main h1")?.textContent === "Inbox"')
    );
    const worker = await send("Runtime.evaluate", {
      expression: "navigator.serviceWorker.ready.then(r => Boolean(r.active))",
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(worker.result.value, true);
    offline = true;

    await send("Network.enable");
    await send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await send("Page.reload");
    await check("Inbox after reloading offline", () =>
      page('document.querySelector("main h1")?.textContent === "Inbox"')
    );

    const quickAdd = "document.querySelector('button[aria-label=\"Quick Add\"]')";
    await check("Quick Add while offline", () => page(`Boolean(${quickAdd})`));
    await page(`${quickAdd}.click()`);
    await check("the Quick Add field", () => page('document.activeElement?.tagName === "INPUT"'));
    await send("Input.insertText", { text: "Offline after the first visit" });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" });

    await check("the task in Inbox", () =>
      page('document.body.textContent.includes("Offline after the first visit")')
    );
    // The task shows before it is saved, and Quick Add closes after that.
    await check("Quick Add to close", () => page("!document.querySelector('dialog[open]')"));
    await send("Page.reload");
    await check("the saved task after a second offline reload", () =>
      page('document.body.textContent.includes("Offline after the first visit")')
    );

    await send("Page.navigate", { url: `${origin}/settings` });
    await check("Settings without visiting it online first", () =>
      page('document.querySelector("main")?.textContent.includes("Accent Colour")')
    );
    await page(
      `document.querySelector('nav[aria-label="Settings"] a[href="/settings/about"]').click()`
    );
    await check("an unvisited linked Settings section offline", () =>
      page('document.querySelector("main")?.textContent.includes("Source Code on GitHub")')
    );
  }, 50_000);
  process.stdout.write("The first visit prepares offline task editing, reloads, and Settings.\n");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
