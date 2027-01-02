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
      entry: { index: fileURLToPath(new URL("long-lists-fixture.tsx", import.meta.url)) },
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
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await send("Page.navigate", { url: origin });
    const press = (label) =>
      check(`the ${label} button`, () =>
        page(`(() => {
          const button = Array.from(document.querySelectorAll("button")).find(
            (item) => item.textContent.trim() === ${JSON.stringify(label)}
          );
          button?.click();
          return Boolean(button);
        })()`)
      );
    const lists =
      "Array.from(document.querySelectorAll('ul[aria-label=\"Invitations for Fixture\"] > li'), (item) => item.querySelectorAll('strong')[1].textContent)";
    const shows = (count, first, last) =>
      check(`invitations ${first} to ${last}`, () =>
        page(
          `${lists}.length === ${count} && ${lists}[0] === "List ${first}" && ${lists}.at(-1) === "List ${last}"`
        )
      );

    await shows(20, 1, 20);
    await page("window.fixture.syncSlowly()");
    await check("a slow answer", () => page("window.fixture.waiting"));
    await press("Decline");
    await shows(20, 2, 21);
    await page("window.fixture.release()");
    await check("the end of the slow answer", () => page("!window.fixture.waiting"));
    assert.equal(await page(`${lists}[0]`), "List 2", "a declined invitation stays away");

    await press("Show More Invitations");
    await shows(40, 2, 41);
    await press("Show More Invitations");
    await shows(44, 2, 45);
    assert.equal(
      await page("document.body.textContent.includes('Show More Invitations')"),
      false,
      "the last page offers no more"
    );

    await send("Page.navigate", { url: `${origin}?changes` });
    const dialog = "document.querySelector('dialog[open]')";
    const changes = `${dialog}?.querySelector("ul")`;
    await check("the approval", () => page(`${changes}?.childElementCount === 40`));
    assert.equal(
      await page(`${dialog}.scrollHeight - ${dialog}.clientHeight`),
      0,
      "only the changes scroll"
    );
  }, 45_000);
} finally {
  await server.close();
}
