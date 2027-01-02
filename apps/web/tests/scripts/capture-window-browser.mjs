import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { check, withPage } from "#web-test/support/browser";

const fixture = await createRsbuild({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  rsbuildConfig: {
    plugins: [pluginReact()],
    source: {
      entry: { index: fileURLToPath(new URL("capture-window-fixture.tsx", import.meta.url)) },
    },
    resolve: {
      alias: { "@web": fileURLToPath(new URL("../../src", import.meta.url)) },
    },
    server: { host: "127.0.0.1", port: 0, printUrls: false },
    dev: { hmr: false, liveReload: false },
  },
});

const { port, server } = await fixture.startDevServer();
try {
  const origin = `http://127.0.0.1:${port}/`;
  await (await fetch(origin)).text();
  await withPage(async ({ page, send }) => {
    await send("Page.navigate", { url: origin });
    const input = 'document.querySelector("input")';
    const result = 'document.querySelector("#capture-result")';
    const submit = () => page('document.querySelector("form").requestSubmit()');
    const alert = () => page('document.querySelector("[role=alert]")?.textContent');
    await check("the capture field has focus", () =>
      page(`Boolean(${input} && document.activeElement === ${input})`)
    );
    await send("Input.insertText", { text: "Save this work" });
    await submit();
    await check("the unconfirmed save", async () => (await alert())?.includes("not confirmed"));
    assert.equal(await page(`${input}.value`), "Save this work");
    assert.equal(await page(`${result}.dataset.hidden`), "0");

    await submit();
    await check("the rejected save", async () => (await alert())?.includes("was not saved"));
    assert.equal(await page(`${input}.value`), "Save this work");
    assert.equal(await page(`${result}.dataset.hidden`), "0");

    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
    await check("Escape hides the capture window", () => page(`${result}.dataset.hidden === "1"`));
    assert.equal(await page(`${result}.dataset.sent`), "2");
    await submit();
    await check("a confirmed retry hides the window", () =>
      page(`${result}.dataset.hidden === "2"`)
    );
    assert.equal(await page(`${input}.value`), "");
  });
} finally {
  await server.close();
}
