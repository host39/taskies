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
      entry: { index: fileURLToPath(new URL("view-choices-fixture.tsx", import.meta.url)) },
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
  const origin = `http://127.0.0.1:${port}`;
  await (await fetch(origin)).text();
  await withPage(async ({ page, send }) => {
    await send("Page.navigate", { url: `${origin}/auth/signup` });
    await check("the only connected account is initially selected", () =>
      page('document.querySelector("select")?.value === "home"')
    );
    await page(`(() => {
      const picker = document.querySelector("select");
      picker.value = "other";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await check("an explicit choice exposes the server address", () =>
      page('Boolean(document.querySelector("input[type=url]"))')
    );
    await page('document.querySelector("button").click()');
    await check("the renamed account has reached the picker", () =>
      page('document.querySelector("select").options[0].textContent.includes("Home 1")')
    );
    assert.equal(await page('document.querySelector("select").value'), "other");
    assert.equal(await page('Boolean(document.querySelector("input[type=url]"))'), true);
  });
  await withPage(async ({ page, send }) => {
    const url = `${origin}/time?period=month&group=project&date=2026-12-17`;
    await send("Page.navigate", { url });
    const selections = () =>
      page(
        'Array.from(document.querySelectorAll("button[aria-pressed=true]"), b => b.textContent)'
      );
    await check("the time report renders", () =>
      page('Boolean(document.querySelector("fieldset"))')
    );
    assert.deepEqual(await selections(), ["Month", "Project"]);
    assert.equal(await page('document.body.textContent.includes("December 2026")'), true);
    await page('document.querySelector("button[aria-label=\\"Next month\\"]").click()');
    await check("moving to the next month updates the address", () =>
      page('new URLSearchParams(location.search).get("date") === "2027-01-01"')
    );
    await send("Page.reload");
    await check("reloading keeps the time report", () =>
      page('document.body.textContent.includes("January 2027")')
    );
    assert.deepEqual(await selections(), ["Month", "Project"]);
    await send("Page.navigate", { url: `${origin}/time?period=year&group=person&date=2027-02-31` });
    await check("unknown values fall back to the default report", () =>
      page(
        'Array.from(document.querySelectorAll("button[aria-pressed=true]"), b => b.textContent).join() === "Week,Task"'
      )
    );
  });
} finally {
  await server.close();
}
