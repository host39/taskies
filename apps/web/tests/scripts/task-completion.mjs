import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";
import { check, withPage } from "#web-test/support/browser";

const preview = await createRsbuild({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  rsbuildConfig: { server: { host: "127.0.0.1", port: 0, printUrls: false } },
});
const { port, server } = await preview.preview();
const origin = `http://127.0.0.1:${port}`;
const task = "document.querySelector('input[aria-label=\"Complete Call Pat\"]')";

try {
  await withPage(async ({ page, send }) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await send("Page.navigate", { url: `${origin}/inbox` });
    await check("inbox", () => page('Boolean(document.querySelector("main#main button"))'));
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "q", text: "q" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "q" });
    await check("quick add field", () => page('document.activeElement?.tagName === "INPUT"'));
    await send("Input.insertText", { text: "Call Pat" });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" });
    await check("the open task", () => page(`Boolean(${task})`));
    await page(`
      const checkbox = ${task};
      checkbox.click();
      checkbox.click();
      document.querySelector('a[href="/today"]').click();
    `);
    await check("navigation unmounted the task", () =>
      page(`location.pathname === "/today" && !${task}`)
    );
    await check("the completion was acknowledged after navigation", () =>
      page('document.querySelector(".toast")?.textContent.includes("Task completed")')
    );
    await send("Page.navigate", { url: `${origin}/completed` });
    await check("the completion was saved once", () => page(`${task}?.checked === true`));
  }, 75_000);
} finally {
  await server.close();
}
