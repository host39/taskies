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
      entry: { index: fileURLToPath(new URL("calendar-drag-fixture.tsx", import.meta.url)) },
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
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const center = (selector, day = false) =>
      page(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)});
        const rect = (${day} ? node.closest(".calendar-day") : node).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
    const drag = async (from, to, target) => {
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...from,
        button: "left",
        clickCount: 1,
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x + 8,
        y: from.y,
        buttons: 1,
      });
      if (target) {
        await check("the drag overlay becomes visible", () =>
          page('Boolean(document.querySelector(".drag-ghost"))')
        );
      }
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...to, buttons: 1 });
      if (target) {
        await check("the new day accepts the drop", () =>
          page(
            `document.querySelector('${target}')?.closest(".calendar-day").dataset.over === "true"`
          )
        );
      }
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...to,
        button: "left",
        clickCount: 1,
      });
    };
    const saved = 'document.getElementById("saved-due").textContent';
    const targetDate = "2027-01-07";
    for (const view of ["month", "week"]) {
      await send("Page.navigate", { url: `${origin}?view=${view}` });
      const real = 'button[aria-label="Repeating task"]';
      const projected = 'button[aria-label="Repeating task, repeats"]';
      await check(`${view} displays the actual task and projected occurrences`, () =>
        page(
          `Boolean(document.querySelector('${real}')) && Boolean(document.querySelector('${projected}'))`
        )
      );
      const targetDay = `button[data-date="${targetDate}"]`;
      const target = await center(targetDay, true);
      await drag(await center(projected), target);
      assert.equal(await page(saved), "2027-01-05", `${view} projected occurrence stays read-only`);
      await drag(await center(real), target, targetDay);
      await check(`${view} saves a new due date from the actual task`, () =>
        page(`${saved} === "${targetDate}"`)
      );
    }
  }, 45_000);
} finally {
  await server.close();
}
