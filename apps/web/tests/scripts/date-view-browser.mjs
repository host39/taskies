import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";
import { check, withPage } from "#web-test/support/browser";

const preview = await createRsbuild({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  rsbuildConfig: { server: { host: "127.0.0.1", port: 0, printUrls: false } },
});
const { port, server } = await preview.preview();
const origin = `http://127.0.0.1:${port}`;

function countDateViews() {
  window.dateViewCalls = {};
  for (const name of ["instantiate", "instantiateStreaming"]) {
    const instantiate = WebAssembly[name];
    WebAssembly[name] = async (...args) => {
      const result = await instantiate(...args);
      const exports = { ...(result.instance ?? result).exports };
      if (!exports.selectView) return result;
      const select = exports.selectView;
      exports.selectView = (...parameters) => {
        // Bindings without Wasm multivalue pass a return pointer before the tasks.
        const firstTaskArgument = Array.isArray(parameters[0]) ? 0 : 1;
        const [tasks, view] = parameters.slice(firstTaskArgument);
        if (tasks.length > 1) {
          const key = view.kind === "upcoming" ? `upcoming:${view.days}` : view.kind;
          window.dateViewCalls[key] = (window.dateViewCalls[key] ?? 0) + 1;
        }
        return select(...parameters);
      };
      return { module: result.module ?? args[0], instance: { exports } };
    };
  }
}

try {
  await withPage(async ({ page, send }) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${countDateViews.toString()})()`,
      runImmediately: true,
    });
    await send("Page.navigate", { url: `${origin}/today` });
    const timer = "document.querySelector('section[aria-label=Timer]')";
    await check("today and its timer", () => page(`Boolean(${timer})`));

    const checkbox = (title) =>
      `document.querySelector(${JSON.stringify(`input[aria-label="Complete ${title}"]`)})`;
    for (const title of ["Focus task", "Review draft", "Write outline"]) {
      await page(`
        Array.from(document.querySelectorAll("main button"))
          .find(button => button.textContent.trim() === "Add Task").click();
      `);
      await check("task editor", () => page('document.activeElement?.ariaLabel === "Task name"'));
      await send("Input.insertText", { text: title });
      await check("task title entered", () =>
        page(`document.activeElement?.value === ${JSON.stringify(title)}`)
      );
      await page('document.querySelector("dialog[open] [type=submit]").click()');
      await check("task editor closed", () =>
        page(`!document.querySelector('dialog[open] input[aria-label="Task name"]')`)
      );
      await check(`task added to Today: ${title}`, () => page(`Boolean(${checkbox(title)})`));
    }

    await page(`
      Array.from(${timer}.querySelectorAll("button"))
        .find(button => button.textContent.trim() === "Start Timer").click();
    `);
    await check("timer switcher", () => page('Boolean(document.querySelector("[role=menuitem]"))'));
    await page(`
      Array.from(document.querySelectorAll("[role=menuitem]"))
        .find(button => button.textContent.trim() === "Focus task").click();
    `);
    await check("timer running", () =>
      page(`${timer}.querySelector(".tag")?.textContent === "Running"`)
    );

    assert((await page("window.dateViewCalls.today")) > 0);
    await page(`window.dateViewCalls = {}; ${checkbox("Review draft")}.click();`);
    await check("task completed and removed from Today", () =>
      page(`!${checkbox("Review draft")}`)
    );
    assert.deepEqual(await page("window.dateViewCalls"), { overdue: 1, today: 1, "upcoming:7": 1 });

    const clock = `${timer}.querySelector("p").textContent`;
    const before = await page(clock);
    await page("window.dateViewCalls = {}");
    await delay(10_000);
    assert.notEqual(await page(clock), before);
    assert.deepEqual(await page("window.dateViewCalls"), {});

    await page(`document.querySelector('a[href="/upcoming"]').click()`);
    const focusTask = checkbox("Focus task");
    await check("Upcoming calendar", () =>
      page(`document.querySelector(".week") && Boolean(${focusTask})`)
    );
    await page(`
      const priority = document.querySelector("select[aria-label=Priority]");
      priority.value = "1";
      priority.dispatchEvent(new Event("change", { bubbles: true }));
    `);
    await check("calendar reflects the priority filter", () => page(`!${focusTask}`));
    await page('document.querySelector("button[aria-label=List]").click()');
    await check("priority filter persists in the Upcoming list", () =>
      page(`!document.querySelector(".week") && !${focusTask}`)
    );
    await page(`document.querySelector('button[aria-label="Clear Priority"]').click()`);
    await check("Upcoming list reflects the cleared filter", () => page(`Boolean(${focusTask})`));
  }, 75_000);
} finally {
  await server.close();
}
