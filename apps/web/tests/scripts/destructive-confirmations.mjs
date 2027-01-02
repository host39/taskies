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
      entry: {
        index: fileURLToPath(new URL("destructive-confirmations-fixture.tsx", import.meta.url)),
      },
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
    const navigate = (view) => send("Page.navigate", { url: `${origin}?${view}` });
    const button = (label, selector = "button") =>
      `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(item =>
        item.querySelector(".pref-label")?.textContent === ${JSON.stringify(label)} || item.textContent?.trim() === ${JSON.stringify(label)} || item.ariaLabel === ${JSON.stringify(label)}
      )`;
    const click = (label, selector) =>
      check(label, () =>
        page(`(() => {
        const control = ${button(label, selector)};
        if (!control || control.disabled) return false;
        control.click();
        return true;
      })()`)
      );
    const text = async (
      label,
      phrases,
      container = 'Array.from(document.querySelectorAll("dialog[open]")).at(-1)'
    ) => {
      await check(label, () =>
        page(`${container}?.textContent.includes(${JSON.stringify(phrases[0])})`)
      );
      const body = await page(`${container}.textContent.replace(/\\s+/g, " ")`);
      for (const phrase of phrases) assert(body.includes(phrase), `${label}: missing "${phrase}"`);
    };

    await navigate("backup");
    await click("Load Test Backup");
    await check("Replace Everything option", () =>
      page(`(() => {
        const label = Array.from(document.querySelectorAll("label")).find(item =>
          item.textContent.includes("Replace Everything")
        );
        const input = label?.querySelector("input");
        if (!input) return false;
        input.click();
        return true;
      })()`)
    );
    await text(
      "backup replacement warning",
      [
        "the account’s server",
        "other devices",
        "people with access",
        "Projects (1)",
        "Tasks (1)",
        "Labels (1)",
      ],
      "document.body"
    );

    await navigate("admin");
    await click("Manage target", "summary");
    await click("Delete Account");
    await text("administrative deletion warning", [
      "sign-in account",
      "lists and sections",
      "tasks",
      "files",
      "time entries",
      "labels",
      "filters",
      "saved views",
      "synced settings",
      "server backups",
      "backup schedule",
      "membership in other lists",
      "shared lists",
    ]);

    await navigate("reset");
    await click("Start Over");
    await text("vault reset warning", [
      "encryption vault",
      "lists and sections",
      "tasks",
      "files",
      "time entries",
      "labels",
      "filters",
      "saved views",
      "synced settings",
      "server backups",
      "backup schedule",
      "lists it joined",
      "lists it shared",
    ]);

    await navigate("disconnect");
    await click("Remove Team Server");
    await text("local disconnection warning", [
      "time entries and attachments",
      "Both options delete this account’s assistant chats",
    ]);

    await navigate("leave");
    const sharedList = 'dialog[aria-label="People in Trip Plan"][open] button';
    await click("Leave List", sharedList);
    const leavePrompt = "document.querySelector('dialog[aria-label=\"Leave Trip Plan?\"][open]')";
    await text(
      "leave-list warning",
      ["time entries and attachments", "Unsent changes"],
      leavePrompt
    );
    const staleClose = await send("Runtime.evaluate", {
      expression: `new Promise(resolve => {
        ${leavePrompt}.dispatchEvent(new Event("close"));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(Boolean(${leavePrompt}))));
      })`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(staleClose.result.value, true, "a stale close event must leave the dialog open");
    assert.equal(await page("document.body.dataset.leaveRequests"), "0");
    await click("Cancel", 'dialog[aria-label="Leave Trip Plan?"][open] button');
    await check("the cancelled Leave List dialog closes", () => page(`!${leavePrompt}`));
    assert.equal(await page("document.body.dataset.leaveRequests"), "0");
    await click("Leave List", sharedList);
    await click("Leave List", 'dialog[aria-label="Leave Trip Plan?"][open] button');
    await check("confirmed leave request", () => page('document.body.dataset.left === "true"'));
    assert.equal(await page("document.body.dataset.leaveRequests"), "1");
  }, 75_000);
} finally {
  await server.close();
}
