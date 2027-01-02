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
      entry: { index: fileURLToPath(new URL("assistant-consent-fixture.tsx", import.meta.url)) },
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
    const requests = 'document.querySelector("#assistant-requests").textContent';
    const tasks = 'document.querySelector("#saved-tasks").textContent';
    const buttons = 'Array.from(document.querySelectorAll("button"))';
    const button = (text, parent = "document") =>
      `Array.from(${parent}.querySelectorAll("button")).find((button) => button.textContent.trim() === ${JSON.stringify(text)})`;
    const dialog = (title) =>
      `Array.from(document.querySelectorAll("dialog[open]")).find((dialog) => dialog.textContent.includes(${JSON.stringify(title)}))`;
    const sendMessage = async () => {
      await check("the assistant composer", () =>
        page('Boolean(document.querySelector("textarea"))')
      );
      await page('document.querySelector("textarea").focus()');
      await send("Input.insertText", { text: "Add my task" });
      await check("the Send button", () =>
        page(
          `${buttons}.some((button) => button.textContent.trim() === "Send" && !button.disabled)`
        )
      );
      await page(`${button("Send")}.click()`);
    };
    await sendMessage();
    const consent = dialog("Use Studio AI?");
    await check("the provider consent prompt or an unexpected request", () =>
      page(`Boolean(${consent}) || ${requests} !== "0"`)
    );
    assert.equal(await page(requests), "0", "the assistant contacted the provider before consent");
    await page(`${button("Cancel", `(${consent})`)}.click()`);
    await check("the closed consent prompt", () => page(`!(${consent})`));
    assert.equal(await page(requests), "0");
    assert.equal(await page(tasks), "0");

    await send("Page.navigate", { url: `${origin}?retry` });
    await check("the new chat fixture", () =>
      page('location.search === "?retry" && Boolean(document.querySelector("textarea"))')
    );
    await sendMessage();
    await check("the consent prompt in a new chat", () => page(`Boolean(${consent})`));
    await page(`${button("Send Message", `(${consent})`)}.click()`);
    const change = dialog("Apply This Change?");
    await check("the separate change approval", () => page(`Boolean(${change})`));
    assert.equal(await page(tasks), "0");
    await page(`${button("Cancel", `(${change})`)}.click()`);
    await check("the assistant response", () =>
      page('document.body.textContent.includes("No changes made.")')
    );
    assert.equal(await page(requests), "2");
    assert.equal(await page(tasks), "0");
  }, 65_000);
} finally {
  await server.close();
}
