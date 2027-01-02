import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { check, withPage } from "#web-test/support/browser";

const title = "document.querySelector('textarea[aria-label=\"Task name\"]')";
const notes = "document.querySelector('textarea[aria-label=Description]')";
const estimate = "document.querySelector('input[placeholder=\"1h 30m\"]')";
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
};

const fixture = await createRsbuild({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  rsbuildConfig: {
    plugins: [pluginReact()],
    source: {
      entry: { index: fileURLToPath(new URL("task-edit-fixture.tsx", import.meta.url)) },
    },
    resolve: {
      alias: { "@web": fileURLToPath(new URL("../../src", import.meta.url)) },
    },
    server: { host: "127.0.0.1", port: 0, printUrls: false },
    dev: { hmr: false, liveReload: false },
  },
});

const { port, server: fixtureServer } = await fixture.startDevServer();
try {
  const origin = `http://127.0.0.1:${port}/`;
  await (await fetch(origin)).text();
  await withPage(async ({ page, send }) => {
    await send("Page.navigate", { url: origin });
    await check("task editor fixture", () => page(`${title}?.value === "Original title"`));
    await page("document.querySelector('[aria-label=\"Time Details\"]').click()");
    await check("estimate field", () => page(`Boolean(${estimate})`));

    await page(`${notes}.focus(); document.getElementById("update").click()`);
    const saved = 'JSON.parse(document.getElementById("saved").textContent)';
    await check("new task values from sync", () => page(`${saved}.title === "Updated title"`));
    assert.equal(await page(`${title}.value`), "Updated title");
    assert.equal(await page(`${notes}.value`), "Updated notes");
    assert.equal(await page(`${estimate}.value`), "45m");
    await page(
      `${notes}.blur(); ${estimate}.focus(); ${estimate}.blur(); ${title}.focus(); ${title}.blur()`
    );
    assert.equal(await page(`${saved}.title`), "Updated title");
    assert.equal(await page(`${saved}.notes`), "Updated notes");
    assert.equal(await page(`${saved}.estimateMinutes`), 45);

    await page(`${notes}.focus(); ${notes}.select()`);
    await send("Input.insertText", { text: "My notes" });
    await page('document.getElementById("update").click()');
    await check("newer notes reached the workspace", () =>
      page(`${saved}.notes === "Later notes"`)
    );
    const keep =
      'Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === "Save My Edit")';
    await check("the notes conflict", () => page(`Boolean(${keep})`));
    assert.equal(await page(`${notes}.value`), "My notes");
    await page(`${notes}.blur()`);
    assert.equal(await page(`${saved}.notes`), "Later notes");
    await page(`${keep}.click()`);
    await check("the user chose their notes", () => page(`${saved}.notes === "My notes"`));

    const secondTab = 'document.getElementById("persist-remotely")';
    await page(`${secondTab}.click()`);
    await check("the other tab saved its edit", () =>
      page(`${secondTab}.dataset.saved === "true"`)
    );
    await page(`${notes}.focus(); ${notes}.select()`);
    await send("Input.insertText", { text: "Stale edit" });
    await page(`${notes}.blur()`);
    await check("stale write refused by storage", () =>
      page('document.getElementById("error").textContent.includes("changed in another tab")')
    );
    const inspect = 'document.getElementById("read-store")';
    await page(`${inspect}.click()`);
    await check("the other tab's notes remain saved", () =>
      page(`${inspect}.dataset.notes === "Second tab notes"`)
    );
    assert.equal(await page(`${notes}.value`), "Stale edit");

    const openRecovery =
      'Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === "Make a New Recovery Key")';
    const recoveryDialog = `document.querySelector('dialog[aria-label="New Recovery Key"]')`;
    const cancelRecovery = `Array.from(${recoveryDialog}.querySelectorAll("button")).find(button => button.textContent.trim() === "Cancel")`;
    await page(`${openRecovery}.click()`);
    await check("recovery dialog opened", () => page(`${recoveryDialog}.open`));
    await page(`${recoveryDialog}.querySelector('button[type="submit"]').click()`);
    await check("recovery preparation disables Cancel", () => page(`${cancelRecovery}.disabled`));
    await page(`${recoveryDialog}.dispatchEvent(new Event("cancel", { cancelable: true }))`);
    assert.equal(await page(`${recoveryDialog}.open`), true);
    await page('document.querySelector("#allow-recovery").click()');
    await check("recovery key is displayed before activation", () =>
      page(`${recoveryDialog}.textContent.includes("fixture-recovery-key")`)
    );
    assert.equal(
      await page(`${recoveryDialog}.querySelector('button[type="submit"]').disabled`),
      true
    );
    assert.equal(await page(`${cancelRecovery}.disabled`), false);
    await page(`${cancelRecovery}.click()`);
    await check("prepared recovery key can be discarded", () => page(`!${recoveryDialog}.open`));
  }, 75_000);
} finally {
  await fixtureServer.close();
}

const dist = new URL("../../dist/", import.meta.url);
await readFile(new URL("index.html", dist));
const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    const path = extname(pathname) ? pathname.slice(1) : "index.html";
    const asset = new URL(path, dist);
    if (!asset.href.startsWith(dist.href)) throw new Error("Outside the web fixture");
    const content = await readFile(asset);
    response
      .writeHead(200, {
        "Content-Type": types[extname(asset.pathname)] ?? "application/octet-stream",
      })
      .end(content);
  } catch {
    response.writeHead(404).end();
  }
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const inbox = `http://127.0.0.1:${server.address().port}/inbox`;
try {
  await withPage(async ({ page, send }) => {
    const viewport = (width, height) =>
      send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    const key = async (key, text) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, text });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key });
    };
    const task = "Water leak";
    const openEditor = async () => {
      await check("task", () =>
        page(`(() => {
          const row = [...document.querySelectorAll("main#main *")].find(
            item => item.children.length === 0 && item.textContent === ${JSON.stringify(task)}
          );
          row?.click();
          return Boolean(row);
        })()`)
      );
      await check("the description field", () => page(`Boolean(${notes})`));
    };
    const typeNotes = async (text) => {
      await page(`${notes}.focus(); ${notes}.select()`);
      await send("Input.insertText", { text });
      assert.equal(await page(`${notes}.value`), text);
    };

    await viewport(390, 844);
    await send("Page.navigate", { url: inbox });
    const quickAdd = `document.querySelector('button.fab[aria-label="Quick Add"]')`;
    await check("the mobile Quick Add button", () => page(`Boolean(${quickAdd})`));
    await page(`${quickAdd}.click()`);
    await check("quick add field", () => page('document.activeElement?.tagName === "INPUT"'));
    await send("Input.insertText", { text: task });
    await key("Enter", "\r");
    await openEditor();
    await typeNotes("Ring the plumber");
    await viewport(844, 390);
    await check("rotated task draft", () =>
      page(`Boolean(document.querySelector('dialog.detail-sheet[open]')) &&
        ${notes}?.value === "Ring the plumber"`)
    );
    await viewport(1280, 900);
    await check("widened task draft", () =>
      page(`Boolean(document.querySelector('aside[aria-label="Task Details"]')) &&
        ${notes}?.value === "Ring the plumber"`)
    );
    await typeNotes("Call before noon");
    await page("window.beforeTaskReload = true");
    await send("Page.reload");
    await check("new page after reload", () => page("!window.beforeTaskReload"));
    await openEditor();
    await check("reloaded task draft", () => page(`${notes}?.value === "Call before noon"`));
    await typeNotes("Send a photo");
    await send("Page.navigate", { url: "about:blank" });
    await send("Page.navigate", { url: inbox });
    await openEditor();
    await check("task draft after leaving the page", () =>
      page(`${notes}?.value === "Send a photo"`)
    );
  }, 75_000);
} finally {
  server.closeAllConnections();
  server.close();
}
