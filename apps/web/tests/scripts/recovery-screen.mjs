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
      entry: { index: fileURLToPath(new URL("recovery-screen-fixture.tsx", import.meta.url)) },
    },
    resolve: { alias: { "@web": fileURLToPath(new URL("../../src", import.meta.url)) } },
    server: { host: "127.0.0.1", port: 0, printUrls: false },
    dev: { hmr: false, liveReload: false },
  },
});
const { port, server } = await fixture.startDevServer();
try {
  const origin = `http://127.0.0.1:${port}/`;
  await (await fetch(origin)).text();
  await withPage(async ({ page, send }) => {
    const key = "document.querySelector('output[aria-label=\"Recovery Key\"]')";
    const saved = "document.querySelector('dialog[open] input[type=\"checkbox\"]')";
    const requests = "window.recoveryFixture.requests";
    const press = async (label, selector = "button") =>
      check(label, () =>
        page(`(() => {
        const node = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(item =>
          (item.querySelector(".pref-label") ?? item).textContent.trim() === ${JSON.stringify(label)}
        );
        const control = node?.matches("label") ? node.querySelector("input") : node;
        if (!control || control.disabled) return false;
        control.click();
        return true;
      })()`)
      );
    const prepare = async (replace) => {
      await send("Page.navigate", { url: `${origin}?${replace ? "replace" : "enable"}` });
      if (replace) await press("Replace Encryption Key");
      else await press("Enable End-to-End Encryption", "label");
      for (const suffix of ["one", "two"]) {
        const input = `document.querySelector('dialog[open] input[id$="-${suffix}"]')`;
        await check("new passphrase field", () => page(`Boolean(${input})`));
        await page(`${input}.focus()`);
        await send("Input.insertText", { text: "test vault passphrase" });
      }
      await press("Continue", "dialog[open] button");
      await check("a protection request", () => page(`${requests}.length === 1`));
      assert.equal(await page(`Boolean(${key} || ${saved})`), false);
    };
    const assertReleased = async () => {
      await check("the recovery surface release", () => page(`${requests}.length === 2`));
      assert.deepEqual(await page(`${requests}[1]`), {
        lease: await page(`${requests}[0].lease`),
        enabled: false,
      });
    };

    for (const replace of [false, true]) {
      await prepare(replace);
      await page("window.recoveryFixture.settle(true)");
      await check("the protected recovery key", () => page(`Boolean(${key} && ${saved})`));
      await press("Cancel", "dialog[open] button");
      await assertReleased();
      assert.equal(await page(`Boolean(${key})`), false);
    }

    await prepare(true);
    await page("window.recoveryFixture.unmount()");
    await assertReleased();
    await page("window.recoveryFixture.settle(true)");
    assert.equal(await page(`Boolean(${key})`), false);

    await prepare(false);
    await page("window.recoveryFixture.settle(false)");
    await check("the protection error", () =>
      page(
        "document.querySelector('dialog[open] [role=alert]')?.textContent.includes(\"Could Not Protect\")"
      )
    );
    assert.equal(await page(`Boolean(${key} || ${saved})`), false);
  }, 75_000);
} finally {
  await server.close();
}
