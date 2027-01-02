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
      entry: { index: fileURLToPath(new URL("sharing-identities-fixture.tsx", import.meta.url)) },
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
    for (const [view, name] of [
      ["invitations", "Invitations for Team Server"],
      ["members", "People"],
    ]) {
      await send("Page.navigate", { url: `${origin}?${view}` });
      const list = `document.querySelector('ul[aria-label="${name}"]')`;
      await check(`two accounts in ${view}`, () => page(`${list}?.children.length === 2`));
      const labels = await page(`Array.from(${list}.children, li => li.textContent)`);
      assert.match(labels[0], /Ann Lee \(ann_lee\)/);
      assert.match(labels[1], /Ann Lee \(ann_l\)/);
      if (view === "members") {
        assert.equal(
          await page(
            "Boolean(document.querySelector('button[aria-label=\"Remove Ann Lee (ann_l)\"]'))"
          ),
          true
        );
      }
    }
  }, 45_000);
} finally {
  await server.close();
}
